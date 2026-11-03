/**
 * OFFLINE integration test — real PostgreSQL, the REAL `TrialEngagementService`
 * (sweep + deliver), the REAL `InternalNotificationService` and recipient
 * resolver, the REAL `EmailService` (only its queue is a recording fake — no
 * email is ever sent, and no provider is configured).
 *
 * What a mocked repository cannot prove, and this does: the ledger's UNIQUE
 * identity under two concurrent sweeps, `ON CONFLICT DO NOTHING` on the in-app
 * dedupe index, the keyset batching, the tenant-eligibility SQL, the
 * conditional status updates, and the recipient permission join.
 *
 * Time is a parameter (`sweep({ now })`, `deliver(job, { now })`), so a whole
 * 14-day trial runs in milliseconds without touching the clock.
 *
 * Runs against a throwaway DB created from DATABASE_URL. Skips cleanly if the DB
 * is unreachable.
 *
 * Run: npx jest --config test/jest-integration.json test/integration/trial-engagement.int-spec.ts
 */
import 'dotenv/config';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { Client } from 'pg';
import { DataSource } from 'typeorm';

import { EmailSuppression } from '../../src/entities/System/EmailSuppression';
import { InAppNotification } from '../../src/entities/Notifications/InAppNotification';
import { NotificationPreference } from '../../src/entities/Notifications/NotificationPreference';
import { User } from '../../src/entities/Auth&RBAC/User';
import { EmailService } from '../../src/modules/email/email.service';
import { EmailSuppressionService } from '../../src/modules/email/email-suppression.service';
import { renderEmail } from '../../src/modules/email/email.templates';
import { InternalNotificationService } from '../../src/modules/notifications/internal/internal-notification.service';
import { NotificationRecipientResolver } from '../../src/modules/notifications/internal/notification-recipient.resolver';
import { SettingKey } from '../../src/modules/platform/settings.registry';
import { TrialEngagementService } from '../../src/modules/subscription-billing/trial-engagement.service';
import { DAY_MS } from '../../src/modules/subscription-billing/trial-engagement.schedule';
import {
  trialMessageEmailKey,
  trialMessageNotificationDedupe,
  trialMessageOutboxKey,
} from '../../src/modules/subscription-billing/trial-engagement-keys';

const TEST_DB =
  process.env.INTEGRATION_TEST_DB_TRIAL ?? 'ziyarati_inttest_trial';
const BASE = process.env.DATABASE_URL ?? '';
const adminUrl = BASE.replace(/\/[^/?]+(\?|$)/, '/postgres$1');
const testUrl = BASE.replace(/\/[^/?]+(\?|$)/, `/${TEST_DB}$1`);

let ds: DataSource;
let available = false;

/** Day 0 of every trial in this file. */
const T0 = new Date('2026-06-01T08:00:00.000Z');
const at = (days: number) => new Date(T0.getTime() + days * DAY_MS);

// ── harness: settings / billing mode / email queue / metrics ────────────────
const flags = { enabled: true, paid: true, interval: 4 };
const settings = {
  getTyped: async (key: SettingKey) =>
    key === SettingKey.TRIAL_MESSAGES_ENABLED ? flags.enabled : flags.interval,
};
const billingMode = { isPaidMode: async () => flags.paid };
const metrics = { recordTrialMessage: jest.fn() };

interface CapturedEmail {
  to: string;
  template: string;
  variables: Record<string, unknown>;
  locale?: string;
  idempotencyKey: string;
  tenantId: string | null;
}
const queued: CapturedEmail[] = [];
let queueFails = false;
const fakeQueue = {
  enqueueEmail: async (job: CapturedEmail) => {
    if (queueFails) throw new Error('redis unavailable');
    queued.push(job);
  },
};

let notifications: InternalNotificationService;
let service: TrialEngagementService;

// ── generic row seeding (fills NOT NULL columns we do not care about) ───────
const colCache = new Map<
  string,
  { column_name: string; data_type: string; udt_name: string }[]
>();
const fkCache = new Map<string, string | undefined>();

async function requiredColumns(table: string) {
  if (!colCache.has(table)) {
    colCache.set(
      table,
      await ds.query(
        `SELECT column_name, data_type, udt_name FROM information_schema.columns
         WHERE table_name = $1 AND is_nullable = 'NO' AND column_default IS NULL`,
        [table],
      ),
    );
  }
  return colCache.get(table)!;
}

async function fkTarget(table: string, column: string) {
  const key = `${table}.${column}`;
  if (!fkCache.has(key)) {
    const [r] = await ds.query(
      `SELECT ccu.table_name AS t FROM information_schema.table_constraints tc
       JOIN information_schema.key_column_usage kcu ON kcu.constraint_name = tc.constraint_name
       JOIN information_schema.constraint_column_usage ccu ON ccu.constraint_name = tc.constraint_name
       WHERE tc.constraint_type = 'FOREIGN KEY' AND kcu.table_name = $1 AND kcu.column_name = $2
       LIMIT 1`,
      [table, column],
    );
    fkCache.set(key, r?.t);
  }
  return fkCache.get(key);
}

let counter = 0;
async function insert(
  table: string,
  over: Record<string, unknown> = {},
): Promise<string> {
  const names: string[] = [];
  const vals: unknown[] = [];
  const cols = await requiredColumns(table);
  const wanted = new Set([
    ...cols.map((c) => c.column_name),
    ...Object.keys(over),
  ]);
  wanted.delete('id');
  for (const name of wanted) {
    names.push(`"${name}"`);
    if (name in over) {
      vals.push(over[name]);
      continue;
    }
    const c = cols.find((x) => x.column_name === name)!;
    const target = await fkTarget(table, name);
    counter++;
    if (target) vals.push(await insert(target));
    else if (c.data_type === 'USER-DEFINED') {
      const [e] = await ds.query(
        `SELECT enumlabel FROM pg_enum e JOIN pg_type t ON t.oid = e.enumtypid WHERE t.typname = $1 ORDER BY enumsortorder LIMIT 1`,
        [c.udt_name],
      );
      vals.push(e.enumlabel);
    } else if (c.data_type.includes('char') || c.data_type === 'text')
      vals.push(`x${counter}-${randomUUID().slice(0, 8)}`);
    else if (c.data_type.includes('timestamp')) vals.push(new Date());
    else if (c.data_type === 'boolean') vals.push(false);
    else if (c.data_type === 'jsonb' || c.data_type === 'json') vals.push('{}');
    else if (c.data_type === 'uuid') vals.push(randomUUID());
    else vals.push(1);
  }
  const sql = `INSERT INTO "${table}" (${names.join(',')}) VALUES (${names.map((_, i) => '$' + (i + 1)).join(',')}) RETURNING id`;
  return (await ds.query(sql, vals))[0].id as string;
}

let planId: string;
let manageRoleId: string;

interface ClinicOpts {
  approval?: string;
  isActive?: boolean;
  deleted?: boolean;
  contactEmail?: string;
  ownerLocale?: string | null;
  ownerCanManage?: boolean;
  durationDays?: number;
  startsAt?: Date;
  status?: string;
  timezone?: string;
  withOwner?: boolean;
}

async function seedClinic(o: ClinicOpts = {}) {
  const n = randomUUID().slice(0, 8);
  const email = o.contactEmail ?? `owner-${n}@clinic.test`;
  const tenantId = await insert('tenants', {
    name: `Clinic ${n}`,
    slug: `clinic-${n}`,
    contact_email: email,
    approval_status: o.approval ?? 'APPROVED',
    is_active: o.isActive ?? true,
    default_timezone: o.timezone ?? 'Asia/Riyadh',
    deleted_at: o.deleted ? new Date() : null,
  });
  const startsAt = o.startsAt ?? T0;
  const subId = await insert('subscriptions', {
    tenantId,
    planId,
    status: o.status ?? 'TRIAL',
    starts_at: startsAt,
    ends_at: new Date(startsAt.getTime() + (o.durationDays ?? 14) * DAY_MS),
  });
  let ownerId: string | null = null;
  if (o.withOwner !== false) {
    ownerId = await insert('users', {
      tenantId,
      email,
      full_name: `Owner ${n}`,
      preferred_locale: o.ownerLocale === undefined ? 'en' : o.ownerLocale,
      is_active: true,
    });
    if (o.ownerCanManage !== false) {
      await insert('user_roles', { userId: ownerId, roleId: manageRoleId });
    }
  }
  return { tenantId, subId, ownerId, email };
}

const ledger = (subId: string) =>
  ds.query(
    `SELECT * FROM trial_engagement_messages WHERE subscription_id = $1 ORDER BY due_at, sequence`,
    [subId],
  );
const inApp = (userId: string | null) =>
  userId
    ? ds.query(
        `SELECT * FROM in_app_notifications WHERE recipient_user_id = $1 ORDER BY created_at`,
        [userId],
      )
    : Promise.resolve([]);
const outbox = () =>
  ds.query(
    `SELECT * FROM outbox_jobs WHERE job_name = 'platform.trialMessage'`,
  );

// ── lifecycle ────────────────────────────────────────────────────────────────
async function boot() {
  const a = new Client({ connectionString: adminUrl });
  await a.connect();
  await a.query(`DROP DATABASE IF EXISTS ${TEST_DB}`);
  await a.query(`CREATE DATABASE ${TEST_DB}`);
  await a.end();
  ds = new DataSource({
    type: 'postgres',
    url: testUrl,
    entities: [
      join(process.cwd(), 'src', 'entities', '**', '!(*.spec).{ts,js}'),
    ],
    migrations: [join(process.cwd(), 'src', 'migrations', '!(*.spec).{ts,js}')],
    synchronize: false,
    migrationsTransactionMode: 'each' as const,
  });
  await ds.initialize();
  await ds.runMigrations();

  planId = await insert('subscription_plans');
  const [existingPerm] = await ds.query(
    `SELECT id FROM permissions WHERE slug = 'subscription.manage' LIMIT 1`,
  );
  const permId =
    existingPerm?.id ??
    (await insert('permissions', { slug: 'subscription.manage' }));
  manageRoleId = await insert('roles', { deleted_at: null });
  await insert('role_permissions', {
    roleId: manageRoleId,
    permissionId: permId,
  });

  notifications = new InternalNotificationService(
    ds.getRepository(InAppNotification),
    ds.getRepository(NotificationPreference),
    new NotificationRecipientResolver(ds.getRepository(User)),
  );
  service = new TrialEngagementService(
    ds,
    notifications,
    new EmailService(
      fakeQueue as never,
      {} as never,
      { get: () => undefined } as never,
    ),
    new EmailSuppressionService(ds.getRepository(EmailSuppression)),
    settings as never,
    billingMode as never,
    metrics as never,
  );
}

beforeAll(async () => {
  if (!BASE) return;
  try {
    await boot();
    available = true;
  } catch (e) {
    console.warn(
      'Trial engagement integration test skipped (no DB):',
      (e as Error).message,
    );
  }
}, 180_000);

afterAll(async () => {
  if (ds?.isInitialized) await ds.destroy();
  if (!available) return;
  const a = new Client({ connectionString: adminUrl });
  await a.connect();
  await a.query(`DROP DATABASE IF EXISTS ${TEST_DB}`);
  await a.end();
});

beforeEach(async () => {
  queued.length = 0;
  queueFails = false;
  flags.enabled = true;
  flags.paid = true;
  flags.interval = 4;
  metrics.recordTrialMessage.mockClear();
  if (!available) return;
  await ds.query(`DELETE FROM trial_feedback`);
  await ds.query(`DELETE FROM trial_engagement_messages`);
  await ds.query(`DELETE FROM outbox_jobs`);
  await ds.query(`DELETE FROM in_app_notifications`);
  await ds.query(`DELETE FROM notification_preferences`);
  await ds.query(`DELETE FROM email_suppressions`);
  await ds.query(`DELETE FROM subscriptions`);
});

const runIf = (name: string, fn: () => Promise<void>, timeout = 60_000) =>
  it(
    name,
    async () => {
      if (!available) return;
      await fn();
    },
    timeout,
  );

// ═════════════════════════════════════════════════════════════════════════════

describe('sweep — claiming', () => {
  runIf(
    'claims the WELCOME for a new trial: one ledger row and one outbox row, in the same transaction',
    async () => {
      const c = await seedClinic();
      const r = await service.sweep({ now: at(0.01) });
      expect(r).toMatchObject({ claimed: 1 });

      const [m, ...rest] = await ledger(c.subId);
      expect(rest).toHaveLength(0);
      expect(m).toMatchObject({
        tenant_id: c.tenantId,
        stage: 'WELCOME',
        sequence: 0,
        status: 'PENDING',
        in_app_status: 'PENDING',
        email_status: 'PENDING',
        attempts: 0,
      });
      // the snapshot of the trial end is what a later change is compared against
      expect(new Date(m.trial_ends_at).getTime()).toBe(at(14).getTime());

      const jobs = await outbox();
      expect(jobs).toHaveLength(1);
      expect(jobs[0]).toMatchObject({
        queue: 'platform',
        job_name: 'platform.trialMessage',
        dedupe_key: trialMessageOutboxKey(m.id),
      });
      expect(jobs[0].payload).toEqual({ messageId: m.id });
      expect(metrics.recordTrialMessage).toHaveBeenCalledWith(
        'welcome',
        'sweep',
        'claimed',
      );
    },
  );

  runIf(
    'does nothing while the feature is off, or while the platform is in free mode',
    async () => {
      const c = await seedClinic();
      flags.enabled = false;
      expect(await service.sweep({ now: at(0.01) })).toEqual({
        claimed: 0,
        batches: 0,
        skipped: 'disabled',
      });
      flags.enabled = true;
      flags.paid = false;
      expect(await service.sweep({ now: at(0.01) })).toEqual({
        claimed: 0,
        batches: 0,
        skipped: 'free_mode',
      });
      expect(await ledger(c.subId)).toHaveLength(0);
      expect(await outbox()).toHaveLength(0);
    },
  );

  runIf('re-running the sweep claims nothing new', async () => {
    const c = await seedClinic();
    expect((await service.sweep({ now: at(0.01) })).claimed).toBe(1);
    expect((await service.sweep({ now: at(0.02) })).claimed).toBe(0);
    expect((await service.sweep({ now: at(0.03) })).claimed).toBe(0);
    expect(await ledger(c.subId)).toHaveLength(1);
    expect(await outbox()).toHaveLength(1);
  });

  /**
   * A forced race, not just two overlapping calls: both sweeps are held at the
   * ledger lookup until BOTH have read an (empty) ledger, so both then try to
   * insert the same message. Without the database's UNIQUE identity +
   * `ON CONFLICT DO NOTHING`, the second insert would throw or duplicate.
   */
  runIf(
    'two sweeps that BOTH saw an empty ledger still claim the message exactly once',
    async () => {
      const c = await seedClinic();
      const original = ds.query.bind(ds);
      let arrived = 0;
      let open!: () => void;
      const gate = new Promise<void>((r) => (open = r));
      const spy = jest.spyOn(ds, 'query').mockImplementation(((
        sql: string,
        ...rest: unknown[]
      ) => {
        if (
          typeof sql === 'string' &&
          /FROM trial_engagement_messages\s+WHERE subscription_id = ANY/.test(
            sql,
          )
        ) {
          if (++arrived >= 2) open();
          return Promise.race([
            gate,
            new Promise((r) => setTimeout(r, 5000)),
          ]).then(() =>
            (original as (...a: unknown[]) => Promise<unknown>)(sql, ...rest),
          );
        }
        return (original as (...a: unknown[]) => Promise<unknown>)(
          sql,
          ...rest,
        );
      }) as never);
      try {
        const [a, b] = await Promise.all([
          service.sweep({ now: at(0.01) }),
          service.sweep({ now: at(0.01) }),
        ]);
        expect(arrived).toBe(2); // the race really happened
        expect(a.claimed + b.claimed).toBe(1);
      } finally {
        spy.mockRestore();
      }
      expect(await ledger(c.subId)).toHaveLength(1);
      expect(await outbox()).toHaveLength(1);
    },
  );

  runIf(
    'walks a 14-day trial: welcome → follow-up 1 (d4) → follow-up 2 (d8) → final (d11), one message each, no burst',
    async () => {
      const c = await seedClinic();
      const stagesAfter = async (day: number) => {
        await service.sweep({ now: at(day) });
        return (await ledger(c.subId)).map(
          (m: { stage: string; sequence: number }) =>
            `${m.stage}:${m.sequence}`,
        );
      };
      expect(await stagesAfter(0.01)).toEqual(['WELCOME:0']);
      expect(await stagesAfter(2)).toEqual(['WELCOME:0']); // nothing due yet
      expect(await stagesAfter(4.01)).toEqual(['WELCOME:0', 'FOLLOW_UP:1']);
      expect(await stagesAfter(7)).toEqual(['WELCOME:0', 'FOLLOW_UP:1']);
      expect(await stagesAfter(8.5)).toEqual([
        'WELCOME:0',
        'FOLLOW_UP:1',
        'FOLLOW_UP:2',
      ]);
      expect(await stagesAfter(11.2)).toEqual([
        'WELCOME:0',
        'FOLLOW_UP:1',
        'FOLLOW_UP:2',
        'FINAL:0',
      ]);
      expect(await stagesAfter(13.5)).toEqual([
        'WELCOME:0',
        'FOLLOW_UP:1',
        'FOLLOW_UP:2',
        'FINAL:0',
      ]);
      expect(await stagesAfter(14.5)).toHaveLength(4); // trial over — nothing more, ever
      expect(await outbox()).toHaveLength(4);
    },
  );

  runIf(
    'catch-up after downtime claims ONLY the latest due message (no welcome to a trial that is days old)',
    async () => {
      const c = await seedClinic();
      await service.sweep({ now: at(9) }); // the worker was down since day 0
      const rows = await ledger(c.subId);
      expect(
        rows.map(
          (m: { stage: string; sequence: number }) =>
            `${m.stage}:${m.sequence}`,
        ),
      ).toEqual(['FOLLOW_UP:2']);
    },
  );

  runIf('honours the configured interval', async () => {
    flags.interval = 7;
    const c = await seedClinic({ durationDays: 30 });
    await service.sweep({ now: at(4.5) });
    expect(
      (await ledger(c.subId)).map((m: { stage: string }) => m.stage),
    ).toEqual([]); // welcome too old, d7 not reached
    await service.sweep({ now: at(7.1) });
    expect(
      (await ledger(c.subId)).map(
        (m: { stage: string; sequence: number }) => `${m.stage}:${m.sequence}`,
      ),
    ).toEqual(['FOLLOW_UP:1']);
  });

  runIf(
    'a 2-day trial gets only its welcome; a 7-day trial gets welcome then final',
    async () => {
      const short = await seedClinic({ durationDays: 2 });
      const week = await seedClinic({ durationDays: 7 });
      for (const d of [0.01, 1, 1.9, 4.2]) await service.sweep({ now: at(d) });
      expect(
        (await ledger(short.subId)).map((m: { stage: string }) => m.stage),
      ).toEqual(['WELCOME']);
      expect(
        (await ledger(week.subId)).map((m: { stage: string }) => m.stage),
      ).toEqual(['WELCOME', 'FINAL']);
    },
  );

  runIf(
    'never claims for a trial that is not TRIAL, is soft-deleted, or has ended',
    async () => {
      const active = await seedClinic({ status: 'ACTIVE' });
      const cancelled = await seedClinic({ status: 'CANCELLED' });
      const ended = await seedClinic({ durationDays: 1 });
      await ds.query(
        `UPDATE subscriptions SET deleted_at = now() WHERE id = $1`,
        [cancelled.subId],
      );
      await service.sweep({ now: at(2) });
      for (const x of [active, cancelled, ended])
        expect(await ledger(x.subId)).toHaveLength(0);
    },
  );

  runIf(
    'tenant eligibility: a clinic awaiting verification IS messaged; rejected, suspended, deleted and deactivated clinics are not',
    async () => {
      const pending = await seedClinic({
        approval: 'PENDING_VERIFICATION',
        isActive: false,
      });
      const awaiting = await seedClinic({
        approval: 'PENDING_APPROVAL',
        isActive: false,
      });
      const rejected = await seedClinic({
        approval: 'REJECTED',
        isActive: false,
      });
      const suspended = await seedClinic({
        approval: 'SUSPENDED',
        isActive: false,
      });
      const deactivated = await seedClinic({
        approval: 'APPROVED',
        isActive: false,
      });
      const deleted = await seedClinic({ deleted: true });
      await service.sweep({ now: at(0.01) });
      expect(await ledger(pending.subId)).toHaveLength(1);
      expect(await ledger(awaiting.subId)).toHaveLength(1);
      for (const x of [rejected, suspended, deactivated, deleted])
        expect(await ledger(x.subId)).toHaveLength(0);
    },
  );

  runIf(
    'keyset batching: 25 trials with batch=7 are all claimed, in 4 batches, each exactly once',
    async () => {
      for (let i = 0; i < 25; i++) await seedClinic({ withOwner: false });
      const r = await service.sweep({
        now: at(0.01),
        batch: 7,
        maxBatches: 10,
      });
      expect(r).toEqual({ claimed: 25, batches: 4 });
      const [{ n }] = await ds.query(
        `SELECT count(*)::int n FROM trial_engagement_messages`,
      );
      expect(n).toBe(25);
      expect((await service.sweep({ now: at(0.02), batch: 7 })).claimed).toBe(
        0,
      );
    },
    120_000,
  );

  runIf(
    'hitting maxBatches is reported (truncated) rather than silent, and a larger cap claims the rest',
    async () => {
      for (let i = 0; i < 9; i++) await seedClinic({ withOwner: false });
      const first = await service.sweep({
        now: at(0.01),
        batch: 3,
        maxBatches: 2,
      });
      expect(first).toEqual({ claimed: 6, batches: 2, truncated: true });
      const second = await service.sweep({
        now: at(0.01),
        batch: 3,
        maxBatches: 10,
      });
      expect(second).toEqual({ claimed: 3, batches: 4 }); // rows 1–6 were skipped as already claimed; batches = 3 full + the empty probe
    },
    120_000,
  );
});

describe('deliver — both channels', () => {
  /** Claims the WELCOME for a seeded clinic and returns its ledger row. */
  async function claimed(c: { subId: string }, day = 0.01) {
    await service.sweep({ now: at(day) });
    const rows = await ledger(c.subId);
    return rows[rows.length - 1] as { id: string; stage: string };
  }

  runIf(
    'sends the welcome in-app AND by email, records both channels, and finishes SENT',
    async () => {
      const c = await seedClinic({ ownerLocale: 'ar-SA' });
      const m = await claimed(c);
      await service.deliver({ messageId: m.id }, { now: at(0.02) });

      const rows = await inApp(c.ownerId);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        key: 'TRIAL_STARTED',
        category: 'BILLING',
        dedupe_key: trialMessageNotificationDedupe(m.id),
        link_url: '/app/dashboard',
        entity_type: 'TrialEngagementMessage',
        entity_id: m.id,
      });
      expect(rows[0].tenantId).toBe(c.tenantId);
      expect(rows[0].variables).toMatchObject({
        daysRemaining: '14',
        endsOn: '2026-06-15',
      });

      expect(queued).toHaveLength(1);
      expect(queued[0]).toMatchObject({
        to: c.email,
        template: 'trial_engagement',
        tenantId: c.tenantId,
        locale: 'ar', // the owner's ar-SA, normalised
        idempotencyKey: trialMessageEmailKey(m.id),
      });
      expect(queued[0].variables).toMatchObject({
        stage: 'WELCOME',
        daysRemaining: 14,
        durationDays: 14,
        endsOn: '2026-06-15',
      });

      const [after] = await ledger(c.subId);
      expect(after).toMatchObject({
        status: 'SENT',
        in_app_status: 'CREATED',
        email_status: 'QUEUED',
        attempts: 1,
        last_error: null,
      });
      expect(after.processed_at).not.toBeNull();
    },
  );

  runIf(
    'the queued email renders in the owner’s language with the server-computed countdown',
    async () => {
      const c = await seedClinic({ ownerLocale: 'ar' });
      await service.sweep({ now: at(8.5) }); // follow-up 2: 6 days left
      const rows = await ledger(c.subId);
      await service.deliver({ messageId: rows[0].id }, { now: at(8.5) });
      const job = queued[0];
      const out = renderEmail(job.template, job.variables, {
        appUrl: 'https://app.example.com',
        locale: job.locale!,
      });
      expect(out.html).toContain('dir="rtl"');
      expect(out.html).toContain('6'); // days remaining card
      expect(out.html).toContain(
        'https://app.example.com/app/trial-feedback?rating=5',
      );
    },
  );

  runIf('a redelivered job after SENT does nothing', async () => {
    const c = await seedClinic();
    const m = await claimed(c);
    await service.deliver({ messageId: m.id }, { now: at(0.02) });
    await service.deliver({ messageId: m.id }, { now: at(0.03) });
    await service.deliver({ messageId: m.id }, { now: at(0.04) });
    expect(await inApp(c.ownerId)).toHaveLength(1);
    expect(queued).toHaveLength(1);
    expect((await ledger(c.subId))[0].attempts).toBe(1);
  });

  runIf(
    'LEDGER UPDATE LOST after both channels were sent: the redelivery cannot create a second notification, and reuses the SAME email key',
    async () => {
      const c = await seedClinic();
      const m = await claimed(c);
      await service.deliver({ messageId: m.id }, { now: at(0.02) });
      // Simulate the crash window: channels sent, ledger never updated.
      await ds.query(
        `UPDATE trial_engagement_messages SET status='PENDING', in_app_status='PENDING', email_status='PENDING', processed_at=NULL WHERE id=$1`,
        [m.id],
      );
      await service.deliver({ messageId: m.id }, { now: at(0.03) });

      expect(await inApp(c.ownerId)).toHaveLength(1); // ON CONFLICT DO NOTHING held
      const keys = queued.map((q) => q.idempotencyKey);
      expect(new Set(keys)).toEqual(new Set([trialMessageEmailKey(m.id)])); // the email_logs claim dedupes on this
      const [after] = await ledger(c.subId);
      expect(after).toMatchObject({
        status: 'SENT',
        in_app_status: 'DUPLICATE',
        email_status: 'QUEUED',
      });
    },
  );

  runIf(
    'EMAIL fails, in-app succeeded: the job throws for retry; the retry sends the email ONLY, never a second in-app',
    async () => {
      const c = await seedClinic();
      const m = await claimed(c);
      const emit = jest.spyOn(notifications, 'emit');

      queueFails = true;
      await expect(
        service.deliver({ messageId: m.id }, { now: at(0.02) }),
      ).rejects.toThrow(/email could not be queued/);
      let [row] = await ledger(c.subId);
      expect(row).toMatchObject({
        status: 'PROCESSING',
        in_app_status: 'CREATED',
        email_status: 'FAILED',
        attempts: 1,
      });
      expect(row.last_error).toContain('email could not be queued');
      expect(await inApp(c.ownerId)).toHaveLength(1);

      queueFails = false;
      await service.deliver({ messageId: m.id }, { now: at(0.03) });
      expect(emit).toHaveBeenCalledTimes(1); // the second attempt did not re-emit in-app
      expect(queued).toHaveLength(1);
      [row] = await ledger(c.subId);
      expect(row).toMatchObject({
        status: 'SENT',
        in_app_status: 'CREATED',
        email_status: 'QUEUED',
        attempts: 2,
        last_error: null,
      });
      emit.mockRestore();
    },
  );

  runIf(
    'IN-APP fails, email succeeded: the retry re-emits in-app ONLY, never a second email',
    async () => {
      const c = await seedClinic();
      const m = await claimed(c);
      const emit = jest.spyOn(notifications, 'emit').mockResolvedValueOnce({
        key: 'TRIAL_STARTED',
        resolved: 0,
        suppressed: 0,
        created: 0,
        error: 'db down',
      });

      await expect(
        service.deliver({ messageId: m.id }, { now: at(0.02) }),
      ).rejects.toThrow(/in-app: db down/);
      let [row] = await ledger(c.subId);
      expect(row).toMatchObject({
        status: 'PROCESSING',
        in_app_status: 'FAILED',
        email_status: 'QUEUED',
      });
      expect(queued).toHaveLength(1); // the email went out independently

      await service.deliver({ messageId: m.id }, { now: at(0.03) });
      expect(queued).toHaveLength(1); // not re-sent
      expect(await inApp(c.ownerId)).toHaveLength(1);
      [row] = await ledger(c.subId);
      expect(row).toMatchObject({
        status: 'SENT',
        in_app_status: 'CREATED',
        email_status: 'QUEUED',
      });
      emit.mockRestore();
    },
  );

  runIf(
    'markFailed records an exhausted job (address scrubbed), but never overwrites a SENT or CANCELLED message',
    async () => {
      const c = await seedClinic();
      const m = await claimed(c);
      await service.markFailed(
        m.id,
        new Error('smtp rejected someone@example.com permanently'),
      );
      let [row] = await ledger(c.subId);
      expect(row.status).toBe('FAILED');
      expect(row.last_error).toContain('[email]');
      expect(row.last_error).not.toContain('someone@example.com');

      // a FAILED message can still be retried to completion
      await service.deliver({ messageId: m.id }, { now: at(0.02) });
      [row] = await ledger(c.subId);
      expect(row.status).toBe('SENT');
      await service.markFailed(m.id, new Error('late failure event'));
      [row] = await ledger(c.subId);
      expect(row.status).toBe('SENT');
    },
  );

  runIf('a message that no longer exists is a quiet no-op', async () => {
    await expect(
      service.deliver({ messageId: randomUUID() }),
    ).resolves.toBeUndefined();
  });
});

describe('deliver — staleness (the trial changed after the claim)', () => {
  async function claimedWelcome() {
    const c = await seedClinic();
    await service.sweep({ now: at(0.01) });
    const [m] = await ledger(c.subId);
    return { c, m };
  }
  const expectCancelledAndSilent = async (c: {
    subId: string;
    ownerId: string | null;
  }) => {
    const [row] = await ledger(c.subId);
    expect(row.status).toBe('CANCELLED');
    expect(await inApp(c.ownerId)).toHaveLength(0);
    expect(queued).toHaveLength(0);
  };

  runIf(
    'upgraded to a paid plan (ACTIVE) → CANCELLED, nothing sent',
    async () => {
      const { c, m } = await claimedWelcome();
      await ds.query(`UPDATE subscriptions SET status='ACTIVE' WHERE id=$1`, [
        c.subId,
      ]);
      await service.deliver({ messageId: m.id }, { now: at(0.02) });
      await expectCancelledAndSilent(c);
      expect(metrics.recordTrialMessage).toHaveBeenCalledWith(
        'welcome',
        'email',
        'stale',
      );
    },
  );

  runIf('cancelled, or soft-deleted → CANCELLED, nothing sent', async () => {
    const a = await claimedWelcome();
    await ds.query(`UPDATE subscriptions SET status='CANCELLED' WHERE id=$1`, [
      a.c.subId,
    ]);
    await service.deliver({ messageId: a.m.id }, { now: at(0.02) });
    await expectCancelledAndSilent(a.c);

    const b = await claimedWelcome();
    await ds.query(`UPDATE subscriptions SET deleted_at=now() WHERE id=$1`, [
      b.c.subId,
    ]);
    await service.deliver({ messageId: b.m.id }, { now: at(0.02) });
    expect((await ledger(b.c.subId))[0].status).toBe('CANCELLED');
  });

  runIf(
    'the trial already ended, or its end date moved after the claim → CANCELLED',
    async () => {
      const a = await claimedWelcome();
      await service.deliver({ messageId: a.m.id }, { now: at(15) });
      expect((await ledger(a.c.subId))[0].status).toBe('CANCELLED');

      const b = await claimedWelcome();
      await ds.query(
        `UPDATE subscriptions SET ends_at = ends_at + interval '5 days' WHERE id=$1`,
        [b.c.subId],
      );
      await service.deliver({ messageId: b.m.id }, { now: at(0.02) });
      expect((await ledger(b.c.subId))[0].status).toBe('CANCELLED');
      expect(queued).toHaveLength(0);
    },
  );

  runIf(
    'the clinic was suspended or deleted after the claim → CANCELLED',
    async () => {
      const a = await claimedWelcome();
      await ds.query(
        `UPDATE tenants SET approval_status='SUSPENDED' WHERE id=$1`,
        [a.c.tenantId],
      );
      await service.deliver({ messageId: a.m.id }, { now: at(0.02) });
      expect((await ledger(a.c.subId))[0].status).toBe('CANCELLED');

      const b = await claimedWelcome();
      await ds.query(`UPDATE tenants SET deleted_at=now() WHERE id=$1`, [
        b.c.tenantId,
      ]);
      await service.deliver({ messageId: b.m.id }, { now: at(0.02) });
      expect((await ledger(b.c.subId))[0].status).toBe('CANCELLED');
      expect(queued).toHaveLength(0);
    },
  );

  runIf(
    'the feature was switched off, or the platform left paid mode, after the claim → CANCELLED',
    async () => {
      const a = await claimedWelcome();
      flags.enabled = false;
      await service.deliver({ messageId: a.m.id }, { now: at(0.02) });
      expect((await ledger(a.c.subId))[0].status).toBe('CANCELLED');

      flags.enabled = true;
      const b = await claimedWelcome();
      flags.paid = false;
      await service.deliver({ messageId: b.m.id }, { now: at(0.02) });
      expect((await ledger(b.c.subId))[0].status).toBe('CANCELLED');
      expect(queued).toHaveLength(0);
    },
  );
});

describe('deliver — recipients, opt-out and skip reasons', () => {
  async function deliverStage(c: { subId: string }, day: number) {
    await service.sweep({ now: at(day) });
    const rows = await ledger(c.subId);
    const m = rows[rows.length - 1];
    await service.deliver({ messageId: m.id }, { now: at(day) });
    return (await ledger(c.subId)).find((r: { id: string }) => r.id === m.id);
  }

  runIf(
    'an owner who muted the TRIAL category loses the FOLLOW-UP on both channels, but still gets the WELCOME and the FINAL',
    async () => {
      const c = await seedClinic({ durationDays: 14 });
      await insert('notification_preferences', {
        user_id: c.ownerId,
        category: 'TRIAL',
        muted: true,
      });

      const welcome = await deliverStage(c, 0.01);
      expect(welcome).toMatchObject({
        status: 'SENT',
        in_app_status: 'CREATED',
        email_status: 'QUEUED',
      });

      const followUp = await deliverStage(c, 4.1);
      expect(followUp).toMatchObject({
        stage: 'FOLLOW_UP',
        status: 'SENT',
        in_app_status: 'MUTED',
        email_status: 'SKIPPED_OPTED_OUT',
      });

      const final = await deliverStage(c, 11.1);
      expect(final).toMatchObject({
        stage: 'FINAL',
        status: 'SENT',
        in_app_status: 'CREATED',
        email_status: 'QUEUED',
      });

      const keys = (await inApp(c.ownerId)).map((r: { key: string }) => r.key);
      expect(keys).toEqual(['TRIAL_STARTED', 'TRIAL_ENDING']);
      expect(queued.map((q) => q.variables.stage)).toEqual([
        'WELCOME',
        'FINAL',
      ]);
    },
  );

  runIf(
    'a follow-up carries the feedback link target and the live countdown',
    async () => {
      const c = await seedClinic();
      const f = await deliverStage(c, 4.1);
      expect(f).toMatchObject({ stage: 'FOLLOW_UP', status: 'SENT' });
      const [n] = await inApp(c.ownerId);
      expect(n).toMatchObject({
        key: 'TRIAL_FOLLOW_UP',
        category: 'TRIAL',
        link_url: '/app/trial-feedback',
      });
      expect(queued[0].variables).toMatchObject({
        stage: 'FOLLOW_UP',
        daysRemaining: 10,
      });
    },
  );

  runIf(
    'an invalid contact address is skipped for email, while in-app still goes out',
    async () => {
      const c = await seedClinic({
        contactEmail: 'not-an-email',
        ownerLocale: 'en',
      });
      const m = await deliverStage(c, 0.01);
      expect(m).toMatchObject({
        status: 'SENT',
        in_app_status: 'CREATED',
        email_status: 'SKIPPED_INVALID',
      });
      expect(queued).toHaveLength(0);
    },
  );

  runIf(
    'a bounced/complaint-suppressed address is skipped for email, while in-app still goes out',
    async () => {
      const c = await seedClinic();
      await insert('email_suppressions', {
        tenant_id: c.tenantId,
        email: c.email,
        reason: 'BOUNCE',
        source: 'ses',
      });
      const m = await deliverStage(c, 0.01);
      expect(m).toMatchObject({
        status: 'SENT',
        in_app_status: 'CREATED',
        email_status: 'SKIPPED_SUPPRESSED',
      });
      expect(queued).toHaveLength(0);
    },
  );

  runIf(
    'no one holds subscription.manage → in-app NO_RECIPIENT (not an error), email still goes to the contact address',
    async () => {
      const c = await seedClinic({ ownerCanManage: false });
      const m = await deliverStage(c, 0.01);
      expect(m).toMatchObject({
        status: 'SENT',
        in_app_status: 'NO_RECIPIENT',
        email_status: 'QUEUED',
      });
      expect(queued).toHaveLength(1);
    },
  );

  runIf(
    'TENANT ISOLATION: another clinic’s owner receives nothing for this clinic’s message, and vice versa',
    async () => {
      const a = await seedClinic();
      const b = await seedClinic();
      await service.sweep({ now: at(0.01) });
      for (const x of [a, b]) {
        const [m] = await ledger(x.subId);
        await service.deliver({ messageId: m.id }, { now: at(0.02) });
      }
      const aRows = await inApp(a.ownerId);
      const bRows = await inApp(b.ownerId);
      expect(aRows).toHaveLength(1);
      expect(bRows).toHaveLength(1);
      expect(aRows[0].tenantId).toBe(a.tenantId);
      expect(bRows[0].tenantId).toBe(b.tenantId);
      expect(aRows[0].entity_id).not.toBe(bRows[0].entity_id);
      // each clinic's email went to its own contact address only
      expect(new Set(queued.map((q) => q.to))).toEqual(
        new Set([a.email, b.email]),
      );
    },
  );

  runIf(
    'the clinic’s calendar date, not UTC’s, is what the owner is told (Asia/Riyadh vs Pacific/Kiritimati)',
    async () => {
      // The trial ends 2026-06-15T20:00Z: that is 23:00 on the 15th in Riyadh (UTC+3) but already
      // 10:00 on the 16th in Kiritimati (UTC+14) — the same instant, two different calendar days.
      const late = new Date('2026-06-01T20:00:00.000Z');
      const riyadh = await seedClinic({
        startsAt: late,
        timezone: 'Asia/Riyadh',
      });
      const kiribati = await seedClinic({
        startsAt: late,
        timezone: 'Pacific/Kiritimati',
      });
      for (const x of [riyadh, kiribati]) {
        await service.sweep({ now: new Date(late.getTime() + 60_000) });
        const rows = await ledger(x.subId);
        await service.deliver(
          { messageId: rows[0].id },
          { now: new Date(late.getTime() + 60_000) },
        );
      }
      const byTo = Object.fromEntries(
        queued.map((q) => [q.to, q.variables.endsOn]),
      );
      expect(byTo[riyadh.email]).toBe('2026-06-15');
      expect(byTo[kiribati.email]).toBe('2026-06-16');
    },
  );
});
