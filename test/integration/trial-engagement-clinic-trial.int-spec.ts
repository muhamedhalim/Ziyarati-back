/**
 * OFFLINE integration test — real PostgreSQL, the REAL `TrialEngagementService`
 * (sweep + deliver), `TenantTrialService` (the approval hook), `EmailDeliveryService`
 * (the provider-outcome write-back) and `InternalNotificationService`. Only the
 * email queue and the email provider are recording fakes — no email is sent.
 *
 * SCOPE: subscription audit 2026-11-11, Phase 2 (SUB-02 / SUB-11 / SUB-19, owner
 * decision D4). The clinic's AUTOMATIC trial (`tenants.trial_started_at` →
 * `trial_ends_at`, NO subscription row) used to get no message at all. This file
 * proves, against real Postgres, that it now gets exactly: WELCOME, day 7,
 * day 10, day 13, ENDED — once each, however the sweeps interleave — and that
 * every message that is NOT sent leaves a recorded reason.
 *
 * Time is a parameter (`sweep({ now })`, `deliver(job, { now })`), so a whole
 * 14-day trial runs in milliseconds.
 *
 * Runs against a throwaway DB created from DATABASE_URL. Skips cleanly if the DB
 * is unreachable.
 *
 * Run: npx jest --config test/jest-integration.json test/integration/trial-engagement-clinic-trial.int-spec.ts
 */
import 'dotenv/config';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { Client } from 'pg';
import { DataSource } from 'typeorm';

import { EmailLog } from '../../src/entities/System/EmailLog';
import { EmailSuppression } from '../../src/entities/System/EmailSuppression';
import { InAppNotification } from '../../src/entities/Notifications/InAppNotification';
import { NotificationPreference } from '../../src/entities/Notifications/NotificationPreference';
import { User } from '../../src/entities/Auth&RBAC/User';
import { TenantApprovalStatus } from '../../src/entities/enums';
import { EmailDeliveryService } from '../../src/modules/email/email-delivery.service';
import { EmailService } from '../../src/modules/email/email.service';
import { EmailSuppressionService } from '../../src/modules/email/email-suppression.service';
import { renderEmail } from '../../src/modules/email/email.templates';
import { InternalNotificationService } from '../../src/modules/notifications/internal/internal-notification.service';
import { NotificationRecipientResolver } from '../../src/modules/notifications/internal/notification-recipient.resolver';
import { SettingKey } from '../../src/modules/platform/settings.registry';
import { TenantTrialService } from '../../src/modules/subscription-billing/tenant-trial.service';
import { TrialEngagementService } from '../../src/modules/subscription-billing/trial-engagement.service';
import { DAY_MS } from '../../src/modules/subscription-billing/trial-engagement.schedule';
import { trialMessageEmailKey } from '../../src/modules/subscription-billing/trial-engagement-keys';

const TEST_DB =
  process.env.INTEGRATION_TEST_DB_TRIAL_WINDOW ??
  'ziyarati_inttest_trial_window';
const BASE = process.env.DATABASE_URL ?? '';
const adminUrl = BASE.replace(/\/[^/?]+(\?|$)/, '/postgres$1');
const testUrl = BASE.replace(/\/[^/?]+(\?|$)/, `/${TEST_DB}$1`);

let ds: DataSource;
let available = false;

/** Day 0 of every trial in this file. */
const T0 = new Date('2026-06-01T08:00:00.000Z');
const at = (days: number) => new Date(T0.getTime() + days * DAY_MS);

// ── harness: settings / billing mode / email queue / metrics ────────────────
const flags = { enabled: true, paid: true, trialDays: 14 };
const settings = {
  getTyped: async (key: SettingKey) => {
    if (key === SettingKey.TRIAL_MESSAGES_ENABLED) return flags.enabled;
    if (key === SettingKey.TRIAL_DURATION_DAYS) return flags.trialDays;
    return 4; // follow-up interval (plan trials only)
  },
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
/** Runs while the email is "in the queue", before `deliverEmail` returns — a fast worker. */
let whileQueued: ((job: CapturedEmail) => Promise<void>) | null = null;
const fakeQueue = {
  enqueueEmail: async (job: CapturedEmail) => {
    queued.push(job);
    if (whileQueued) await whileQueued(job);
  },
};

let service: TrialEngagementService;
let tenantTrial: TenantTrialService;
let emailDelivery: EmailDeliveryService;
const provider = {
  name: 'noop',
  send: jest.fn(),
};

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
  /** `null` = a clinic with NO trial window at all. */
  window?: { startsAt: Date; endsAt: Date } | null;
  ownerLocale?: string | null;
}

/** A clinic on the AUTOMATIC trial: a window on the tenant row, no subscription. */
async function seedWindowClinic(o: ClinicOpts = {}) {
  const n = randomUUID().slice(0, 8);
  const email = `owner-${n}@clinic.test`;
  const window =
    o.window === undefined ? { startsAt: T0, endsAt: at(14) } : o.window;
  const tenantId = await insert('tenants', {
    name: `Clinic ${n}`,
    slug: `clinic-${n}`,
    contact_email: email,
    approval_status: o.approval ?? 'APPROVED',
    is_active: o.isActive ?? true,
    default_timezone: 'Asia/Riyadh',
    deleted_at: null,
    trial_started_at: window?.startsAt ?? null,
    trial_ends_at: window?.endsAt ?? null,
  });
  const ownerId = await insert('users', {
    tenantId,
    email,
    full_name: `Owner ${n}`,
    preferred_locale: o.ownerLocale === undefined ? 'en' : o.ownerLocale,
    is_active: true,
  });
  await insert('user_roles', { userId: ownerId, roleId: manageRoleId });
  return { tenantId, ownerId, email };
}

const winLedger = (tenantId: string) =>
  ds.query(
    `SELECT * FROM trial_engagement_messages
      WHERE tenant_id = $1 AND subscription_id IS NULL ORDER BY due_at, sequence`,
    [tenantId],
  );
const stagesOf = (rows: { stage: string }[]) => rows.map((r) => r.stage);
const inApp = (userId: string) =>
  ds.query(
    `SELECT * FROM in_app_notifications WHERE recipient_user_id = $1 ORDER BY created_at`,
    [userId],
  );
const outbox = () =>
  ds.query(
    `SELECT * FROM outbox_jobs WHERE job_name = 'platform.trialMessage'`,
  );

/** Delivers every message the sweep left PENDING, as the worker would. */
async function deliverPending(now: Date): Promise<number> {
  const rows: { id: string }[] = await ds.query(
    `SELECT id FROM trial_engagement_messages WHERE status = 'PENDING' ORDER BY due_at`,
  );
  for (const r of rows) await service.deliver({ messageId: r.id }, { now });
  return rows.length;
}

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

  const notifications = new InternalNotificationService(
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
  tenantTrial = new TenantTrialService(
    ds,
    settings as never,
    billingMode as never,
  );
  emailDelivery = new EmailDeliveryService(
    ds.getRepository(EmailLog),
    { resolve: () => provider } as never,
    { get: () => undefined } as never,
    ds,
  );
}

beforeAll(async () => {
  if (!BASE) return;
  try {
    await boot();
    available = true;
  } catch (e) {
    console.warn(
      'Clinic-trial integration test skipped (no DB):',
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
  whileQueued = null;
  flags.enabled = true;
  flags.paid = true;
  flags.trialDays = 14;
  metrics.recordTrialMessage.mockClear();
  provider.send.mockReset();
  if (!available) return;
  await ds.query(`DELETE FROM trial_engagement_messages`);
  await ds.query(`DELETE FROM outbox_jobs`);
  await ds.query(`DELETE FROM in_app_notifications`);
  await ds.query(`DELETE FROM notification_preferences`);
  await ds.query(`DELETE FROM email_suppressions`);
  await ds.query(`DELETE FROM email_logs`);
  await ds.query(`DELETE FROM subscriptions`);
  // Every test starts with NO clinic in a trial window — the sweep reads all tenants.
  await ds.query(
    `UPDATE tenants SET trial_started_at = NULL, trial_ends_at = NULL
      WHERE trial_started_at IS NOT NULL`,
  );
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

describe('clinic trial — the D4 calendar, end to end', () => {
  runIf(
    'a 14-day trial receives WELCOME, day 7, day 10, day 13 and ENDED — once each, in-app and by email, in order',
    async () => {
      const c = await seedWindowClinic();

      // Sweep + deliver every 12 hours for 15 days: the sweep re-runs 30 times
      // and must still claim each message exactly once.
      for (let step = 0; step <= 30; step++) {
        const now = at(0.01 + step * 0.5);
        await service.sweep({ now });
        await deliverPending(now);
      }

      const rows = await winLedger(c.tenantId);
      expect(stagesOf(rows)).toEqual([
        'WELCOME',
        'DAY_7',
        'DAY_10',
        'DAY_13',
        'ENDED',
      ]);
      for (const r of rows) {
        expect(r).toMatchObject({
          subscription_id: null,
          sequence: 0,
          status: 'SENT',
          in_app_status: 'CREATED',
          email_status: 'QUEUED',
          cancel_reason: null,
        });
      }
      // due at the exact fixed days from the start
      expect(rows.map((r) => (new Date(r.due_at).getTime() - T0.getTime()) / DAY_MS)).toEqual([
        0, 7, 10, 13, 14,
      ]);

      // In-app: the owner sees five notifications, each its own catalog key.
      const notes = await inApp(c.ownerId);
      expect(notes.map((n: { key: string }) => n.key)).toEqual([
        'TRIAL_STARTED',
        'TRIAL_REMINDER',
        'TRIAL_ENDING',
        'TRIAL_ENDING',
        'TRIAL_ENDED',
      ]);
      expect(notes[4].link_url).toBe('/app/billing'); // "subscribe now" leads to billing

      // Email: five, with the template's copy variant per stage and the real days left.
      expect(queued.map((q) => q.variables.stage)).toEqual([
        'WELCOME',
        'REMINDER',
        'ENDING',
        'ENDING',
        'ENDED',
      ]);
      expect(queued.map((q) => q.variables.daysRemaining)).toEqual([
        14, 7, 4, 1, 0,
      ]);
      expect(new Set(queued.map((q) => q.idempotencyKey)).size).toBe(5);

      // Exactly five outbox jobs, one per message.
      expect(await outbox()).toHaveLength(5);
    },
  );

  runIf(
    'the claimed message and its outbox job are written together, and a second sweep claims nothing',
    async () => {
      const c = await seedWindowClinic();
      const first = await service.sweep({ now: at(0.01) });
      expect(first).toMatchObject({ claimed: 1 });

      const [m, ...rest] = await winLedger(c.tenantId);
      expect(rest).toHaveLength(0);
      expect(m).toMatchObject({
        stage: 'WELCOME',
        status: 'PENDING',
        subscription_id: null,
      });
      expect(new Date(m.trial_ends_at).getTime()).toBe(at(14).getTime());
      expect(await outbox()).toHaveLength(1);

      expect(await service.sweep({ now: at(0.02) })).toMatchObject({ claimed: 0 });
      expect(await winLedger(c.tenantId)).toHaveLength(1);
      expect(await outbox()).toHaveLength(1);
    },
  );

  runIf(
    'two sweeps racing (two worker replicas) claim each message exactly once',
    async () => {
      const c = await seedWindowClinic();
      const [a, b] = await Promise.all([
        service.sweep({ now: at(7.01) }),
        service.sweep({ now: at(7.01) }),
      ]);
      // whichever lost the race recorded the rest as already-claimed
      expect(a.claimed + b.claimed).toBe(1); // DAY_7 (the welcome is 7 days old → MISSED)
      const rows = await winLedger(c.tenantId);
      expect(stagesOf(rows)).toEqual(['WELCOME', 'DAY_7']);
      expect(rows.filter((r) => r.status === 'PENDING')).toHaveLength(1);
      expect(await outbox()).toHaveLength(1);
    },
  );

  runIf(
    'a clinic with no trial window, and one whose window has not started, owe nothing',
    async () => {
      const none = await seedWindowClinic({ window: null });
      const future = await seedWindowClinic({
        window: { startsAt: at(30), endsAt: at(44) },
      });
      await service.sweep({ now: at(1) });
      expect(await winLedger(none.tenantId)).toHaveLength(0);
      expect(await winLedger(future.tenantId)).toHaveLength(0);
    },
  );

  runIf(
    'only an eligible clinic is read: rejected, suspended and deactivated clinics get nothing',
    async () => {
      const rejected = await seedWindowClinic({ approval: 'REJECTED' });
      const suspended = await seedWindowClinic({ approval: 'SUSPENDED' });
      const deactivated = await seedWindowClinic({ isActive: false });
      const ok = await seedWindowClinic();
      await service.sweep({ now: at(0.01) });
      expect(await winLedger(rejected.tenantId)).toHaveLength(0);
      expect(await winLedger(suspended.tenantId)).toHaveLength(0);
      expect(await winLedger(deactivated.tenantId)).toHaveLength(0);
      expect(await winLedger(ok.tenantId)).toHaveLength(1);
    },
  );

  runIf(
    'does nothing while the feature is off, or in free mode — what production does today',
    async () => {
      const c = await seedWindowClinic();
      flags.enabled = false;
      expect(await service.sweep({ now: at(0.01) })).toMatchObject({
        claimed: 0,
        skipped: 'disabled',
      });
      flags.enabled = true;
      flags.paid = false;
      expect(await service.sweep({ now: at(0.01) })).toMatchObject({
        claimed: 0,
        skipped: 'free_mode',
      });
      expect(await winLedger(c.tenantId)).toHaveLength(0);
      expect(await outbox()).toHaveLength(0);
    },
  );
});

describe('clinic trial — nothing is dropped silently (worker down / feature just enabled)', () => {
  runIf(
    'enabling messaging on a clinic already on day 12 records the old messages MISSED and sends none of them',
    async () => {
      const c = await seedWindowClinic();
      const r = await service.sweep({ now: at(12) });
      expect(r).toMatchObject({ claimed: 0, missed: 3 });

      const rows = await winLedger(c.tenantId);
      expect(rows.map((x) => `${x.stage}:${x.status}:${x.cancel_reason}`)).toEqual([
        'WELCOME:CANCELLED:MISSED',
        'DAY_7:CANCELLED:MISSED',
        'DAY_10:CANCELLED:MISSED',
      ]);
      expect(rows.every((x) => x.processed_at !== null)).toBe(true);
      expect(await outbox()).toHaveLength(0);
      expect(queued).toHaveLength(0);
      expect(metrics.recordTrialMessage).toHaveBeenCalledWith('day_7', 'sweep', 'missed');

      // …and the next scheduled message still arrives on time.
      expect(await service.sweep({ now: at(13.2) })).toMatchObject({ claimed: 1 });
      expect(stagesOf(await winLedger(c.tenantId))).toContain('DAY_13');
    },
  );

  runIf(
    'a worker that was down for 20 hours still sends the reminder that fell inside the gap',
    async () => {
      const c = await seedWindowClinic();
      await service.sweep({ now: at(0.01) });
      await deliverPending(at(0.02));
      // nothing runs for a week + 20 hours…
      const r = await service.sweep({ now: new Date(at(7).getTime() + 20 * 3_600_000) });
      expect(r).toMatchObject({ claimed: 1 });
      const rows = await winLedger(c.tenantId);
      expect(rows.find((x) => x.stage === 'DAY_7')?.status).toBe('PENDING');
    },
  );

  runIf(
    'the ENDED notice is still sent three days after the end — the clinic is still locked',
    async () => {
      const c = await seedWindowClinic();
      const r = await service.sweep({ now: at(17) });
      expect(r.claimed).toBe(1);
      const rows = await winLedger(c.tenantId);
      expect(rows.find((x) => x.stage === 'ENDED')?.status).toBe('PENDING');
      await deliverPending(at(17.01));
      expect(queued.map((q) => q.variables.stage)).toEqual(['ENDED']);
    },
  );

  runIf(
    'a clinic whose trial ended more than a week ago is outside the sweep horizon: nothing is read for it any more',
    async () => {
      const c = await seedWindowClinic();
      const r = await service.sweep({ now: at(30) });
      expect(r.claimed).toBe(0);
      expect(await winLedger(c.tenantId)).toHaveLength(0);
    },
  );
});

describe('clinic trial — a message that stopped being true is CANCELLED with its reason', () => {
  async function claimedDay7() {
    const c = await seedWindowClinic();
    await service.sweep({ now: at(7.01) });
    const rows = await winLedger(c.tenantId);
    const m = rows.find((r) => r.stage === 'DAY_7')!;
    return { c, m };
  }
  const state = async (id: string) =>
    (
      await ds.query(
        `SELECT status, cancel_reason, in_app_status, email_status FROM trial_engagement_messages WHERE id = $1`,
        [id],
      )
    )[0];

  runIf(
    'the clinic bought a paid subscription after the claim: no reminder, reason PAID',
    async () => {
      const { c, m } = await claimedDay7();
      await insert('subscriptions', {
        tenantId: c.tenantId,
        planId,
        status: 'ACTIVE',
        starts_at: at(7),
        ends_at: at(37),
      });
      await service.deliver({ messageId: m.id }, { now: at(7.02) });

      expect(await state(m.id)).toMatchObject({
        status: 'CANCELLED',
        cancel_reason: 'PAID',
        in_app_status: 'PENDING',
        email_status: 'PENDING',
      });
      expect(queued).toHaveLength(0);
      expect(await inApp(c.ownerId)).toHaveLength(0);
    },
  );

  runIf(
    'a clinic that already holds a paid subscription is not even read by the sweep',
    async () => {
      const c = await seedWindowClinic();
      await insert('subscriptions', {
        tenantId: c.tenantId,
        planId,
        status: 'ACTIVE',
        starts_at: at(0),
        ends_at: at(30),
      });
      await service.sweep({ now: at(10.01) });
      await service.sweep({ now: at(14.5) });
      expect(await winLedger(c.tenantId)).toHaveLength(0);
    },
  );

  runIf(
    'the trial was extended after the claim: reason WINDOW_CHANGED',
    async () => {
      const { c, m } = await claimedDay7();
      await ds.query(`UPDATE tenants SET trial_ends_at = $2 WHERE id = $1`, [
        c.tenantId,
        at(21),
      ]);
      await service.deliver({ messageId: m.id }, { now: at(7.02) });
      expect(await state(m.id)).toMatchObject({
        status: 'CANCELLED',
        cancel_reason: 'WINDOW_CHANGED',
      });
      expect(queued).toHaveLength(0);
    },
  );

  runIf(
    'the clinic was suspended after the claim: reason INELIGIBLE',
    async () => {
      const { c, m } = await claimedDay7();
      await ds.query(
        `UPDATE tenants SET approval_status = 'SUSPENDED' WHERE id = $1`,
        [c.tenantId],
      );
      await service.deliver({ messageId: m.id }, { now: at(7.02) });
      expect(await state(m.id)).toMatchObject({
        status: 'CANCELLED',
        cancel_reason: 'INELIGIBLE',
      });
    },
  );

  runIf(
    'messaging was switched off, or the platform went FREE, after the claim: reason ENGINE_INACTIVE',
    async () => {
      const { m } = await claimedDay7();
      flags.paid = false;
      await service.deliver({ messageId: m.id }, { now: at(7.02) });
      expect(await state(m.id)).toMatchObject({
        status: 'CANCELLED',
        cancel_reason: 'ENGINE_INACTIVE',
      });
      expect(queued).toHaveLength(0);
    },
  );

  runIf(
    'a "N days left" reminder that is delivered after the trial ended: reason TRIAL_OVER — but ENDED itself is exempt',
    async () => {
      const c = await seedWindowClinic();
      await service.sweep({ now: at(13.01) });
      const day13 = (await winLedger(c.tenantId)).find((r) => r.stage === 'DAY_13')!;
      await service.sweep({ now: at(14.01) });
      const ended = (await winLedger(c.tenantId)).find((r) => r.stage === 'ENDED')!;

      await service.deliver({ messageId: day13.id }, { now: at(14.02) });
      await service.deliver({ messageId: ended.id }, { now: at(14.02) });

      expect(await state(day13.id)).toMatchObject({
        status: 'CANCELLED',
        cancel_reason: 'TRIAL_OVER',
      });
      expect(await state(ended.id)).toMatchObject({
        status: 'SENT',
        cancel_reason: null,
      });
      expect(queued.map((q) => q.variables.stage)).toEqual(['ENDED']);
    },
  );
});

describe('clinic trial — recipients and opt-out', () => {
  runIf(
    'the day-7 check-in can be muted; the welcome, the ending reminders and ENDED cannot',
    async () => {
      const c = await seedWindowClinic();
      await insert('notification_preferences', {
        user_id: c.ownerId,
        category: 'TRIAL',
        muted: true,
      });
      for (let step = 0; step <= 30; step++) {
        const now = at(0.01 + step * 0.5);
        await service.sweep({ now });
        await deliverPending(now);
      }
      expect(queued.map((q) => q.variables.stage)).toEqual([
        'WELCOME',
        'ENDING',
        'ENDING',
        'ENDED',
      ]);
      const day7 = (await winLedger(c.tenantId)).find((r) => r.stage === 'DAY_7')!;
      expect(day7).toMatchObject({
        status: 'SENT',
        email_status: 'SKIPPED_OPTED_OUT',
        in_app_status: 'MUTED',
      });
    },
  );

  runIf('the email goes in the owner’s language', async () => {
    const c = await seedWindowClinic({ ownerLocale: 'ar-SA' });
    await service.sweep({ now: at(14.01) });
    await deliverPending(at(14.02));
    const job = queued[0];
    expect(job).toMatchObject({ to: c.email, locale: 'ar' });
    const out = renderEmail(job.template, job.variables, {
      appUrl: 'https://app.example.com',
      locale: job.locale!,
    });
    expect(out.subject).toBe('انتهت فترتك التجريبية — اشترك الآن');
    expect(out.html).toContain('https://app.example.com/app/billing');
  });
});

describe('clinic trial — the approval hook (D4: welcome at approval, same transaction)', () => {
  async function approve(tenantId: string, thenThrow = false) {
    await ds.transaction(async (manager) => {
      await manager.query(
        `UPDATE tenants SET approval_status = 'APPROVED', is_active = true WHERE id = $1`,
        [tenantId],
      );
      const started = await tenantTrial.startOnFirstApproval(
        manager,
        tenantId,
        TenantApprovalStatus.PENDING_APPROVAL,
      );
      if (started) await tenantTrial.claimWelcomeOnApproval(manager, tenantId);
      if (thenThrow) throw new Error('approval rolled back');
    });
  }

  runIf(
    'the approval writes the window, the WELCOME ledger row and its outbox job atomically',
    async () => {
      const c = await seedWindowClinic({
        approval: 'PENDING_APPROVAL',
        isActive: false,
        window: null,
      });
      await approve(c.tenantId);

      const [t] = await ds.query(
        `SELECT trial_started_at, trial_ends_at FROM tenants WHERE id = $1`,
        [c.tenantId],
      );
      expect(t.trial_started_at).not.toBeNull();
      const rows = await winLedger(c.tenantId);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ stage: 'WELCOME', status: 'PENDING' });
      expect(await outbox()).toHaveLength(1);

      // The worker later delivers it — and the sweep that follows adds nothing.
      const now = new Date(t.trial_started_at);
      await deliverPending(now);
      expect(queued.map((q) => q.variables.stage)).toEqual(['WELCOME']);
      const after = await service.sweep({ now: new Date(now.getTime() + 60_000) });
      expect(after.claimed).toBe(0);
      expect(await winLedger(c.tenantId)).toHaveLength(1);
    },
  );

  runIf(
    'a rolled-back approval leaves neither a window, a ledger row nor an outbox job',
    async () => {
      const c = await seedWindowClinic({
        approval: 'PENDING_APPROVAL',
        isActive: false,
        window: null,
      });
      await expect(approve(c.tenantId, true)).rejects.toThrow('rolled back');
      const [t] = await ds.query(
        `SELECT trial_started_at FROM tenants WHERE id = $1`,
        [c.tenantId],
      );
      expect(t.trial_started_at).toBeNull();
      expect(await winLedger(c.tenantId)).toHaveLength(0);
      expect(await outbox()).toHaveLength(0);
    },
  );

  runIf(
    'in FREE mode (production today) approving a clinic writes the window and NO message',
    async () => {
      flags.paid = false;
      const c = await seedWindowClinic({
        approval: 'PENDING_APPROVAL',
        isActive: false,
        window: null,
      });
      await approve(c.tenantId);
      const [t] = await ds.query(
        `SELECT trial_started_at FROM tenants WHERE id = $1`,
        [c.tenantId],
      );
      expect(t.trial_started_at).not.toBeNull();
      expect(await winLedger(c.tenantId)).toHaveLength(0);
      expect(await outbox()).toHaveLength(0);
    },
  );
});

describe('clinic trial — the provider’s answer reaches the ledger (SUB-11)', () => {
  async function deliveredWelcome() {
    const c = await seedWindowClinic();
    await service.sweep({ now: at(0.01) });
    await deliverPending(at(0.02));
    const [m] = await winLedger(c.tenantId);
    return { c, m };
  }
  const ledgerRow = async (id: string) =>
    (
      await ds.query(
        `SELECT email_status, sent_at, provider_message_id, status, last_error
           FROM trial_engagement_messages WHERE id = $1`,
        [id],
      )
    )[0];
  const logRow = async (key: string) =>
    (
      await ds.query(
        `SELECT status, provider_message_id FROM email_logs WHERE idempotency_key = $1`,
        [key],
      )
    )[0];

  runIf(
    'queued → provider accepted: the ledger carries SENT, the time and the provider id',
    async () => {
      const { m } = await deliveredWelcome();
      expect((await ledgerRow(m.id)).email_status).toBe('QUEUED');

      provider.send.mockResolvedValue({ success: true, providerMessageId: 'ses-777' });
      await emailDelivery.deliver(queued[0] as never);

      expect(await ledgerRow(m.id)).toMatchObject({
        email_status: 'SENT',
        provider_message_id: 'ses-777',
      });
      expect((await ledgerRow(m.id)).sent_at).not.toBeNull();
      expect(await logRow(trialMessageEmailKey(m.id))).toMatchObject({
        status: 'SENT',
        provider_message_id: 'ses-777',
      });
    },
  );

  runIf(
    'a fast email worker that finishes before deliver() returns is NOT overwritten back to QUEUED',
    async () => {
      provider.send.mockResolvedValue({ success: true, providerMessageId: 'ses-fast' });
      whileQueued = async (job) => {
        await emailDelivery.deliver(job as never); // the worker beats the line after enqueue
      };
      const c = await seedWindowClinic();
      await service.sweep({ now: at(0.01) });
      await deliverPending(at(0.02));
      const [m] = await winLedger(c.tenantId);
      expect(await ledgerRow(m.id)).toMatchObject({
        email_status: 'SENT',
        provider_message_id: 'ses-fast',
      });
    },
  );

  runIf(
    'a permanent provider failure after the message was handed on: email FAILED and the message FAILED with a scrubbed reason',
    async () => {
      const { m } = await deliveredWelcome();
      provider.send.mockResolvedValue({
        success: false,
        error: 'recipient rejected owner@clinic.test',
        transient: false,
      });
      await expect(emailDelivery.deliver(queued[0] as never)).rejects.toThrow();

      const row = await ledgerRow(m.id);
      expect(row).toMatchObject({ email_status: 'FAILED', status: 'FAILED' });
      expect(row.last_error).not.toContain('@');
    },
  );

  runIf(
    'a transient failure marks the email FAILED but leaves the message as it was (the job retries), and a retry that succeeds ends SENT',
    async () => {
      const { m } = await deliveredWelcome();
      provider.send.mockResolvedValueOnce({
        success: false,
        error: 'throttled',
        transient: true,
      });
      await expect(emailDelivery.deliver(queued[0] as never)).rejects.toThrow();
      expect(await ledgerRow(m.id)).toMatchObject({
        email_status: 'FAILED',
        status: 'SENT',
      });

      provider.send.mockResolvedValue({ success: true, providerMessageId: 'ses-retry' });
      await emailDelivery.deliver(queued[0] as never);
      expect(await ledgerRow(m.id)).toMatchObject({
        email_status: 'SENT',
        provider_message_id: 'ses-retry',
        status: 'SENT',
      });
    },
  );

  runIf(
    'an SES bounce for that provider id marks the log row and the ledger BOUNCED',
    async () => {
      const { m } = await deliveredWelcome();
      provider.send.mockResolvedValue({ success: true, providerMessageId: 'ses-bounce' });
      await emailDelivery.deliver(queued[0] as never);

      await expect(
        emailDelivery.recordProviderFeedback('ses-bounce', 'BOUNCED'),
      ).resolves.toBe(true);

      expect((await ledgerRow(m.id)).email_status).toBe('BOUNCED');
      expect((await logRow(trialMessageEmailKey(m.id))).status).toBe('BOUNCED');
      // idempotent: a redelivered SES event changes nothing
      await expect(
        emailDelivery.recordProviderFeedback('ses-bounce', 'BOUNCED'),
      ).resolves.toBe(false);
    },
  );

  runIf(
    'a delivered-then-redelivered job does not send a second email once the provider already accepted it',
    async () => {
      const { m } = await deliveredWelcome();
      provider.send.mockResolvedValue({ success: true, providerMessageId: 'ses-1' });
      await emailDelivery.deliver(queued[0] as never);
      // the platform job is redelivered after the email already went out
      await ds.query(
        `UPDATE trial_engagement_messages SET status = 'PROCESSING', in_app_status = 'FAILED' WHERE id = $1`,
        [m.id],
      );
      await service.deliver({ messageId: m.id }, { now: at(0.03) });
      expect(queued).toHaveLength(1); // EMAIL_DONE includes SENT: no second email queued
    },
  );
});

// ═════════════════════════════════════════════════════════════════════════════

describe('clinic trial — after the one-time paid activation (SUB-01 / D4)', () => {
  /** The two writes the activation makes for a clinic that must be given a fresh window. */
  async function activate(tenantId: string) {
    await ds.query(
      `UPDATE tenants SET trial_started_at = $2, trial_ends_at = $3 WHERE id = $1`,
      [tenantId, T0, at(14)],
    );
    await ds.query(
      `DELETE FROM trial_engagement_messages WHERE tenant_id = $1 AND subscription_id IS NULL`,
      [tenantId],
    );
  }

  runIf(
    'an existing clinic whose old window already sent everything gets the whole calendar again for its new window',
    async () => {
      const oldStart = at(-60);
      const c = await seedWindowClinic({
        window: { startsAt: oldStart, endsAt: new Date(oldStart.getTime() + 14 * DAY_MS) },
      });
      // Its earlier window ran its course (the ledger now holds the whole old sequence as SENT).
      for (let step = 0; step <= 30; step++) {
        const now = new Date(oldStart.getTime() + (0.01 + step * 0.5) * DAY_MS);
        await service.sweep({ now });
        await deliverPending(now);
      }
      expect(stagesOf(await winLedger(c.tenantId))).toEqual(['WELCOME', 'DAY_7', 'DAY_10', 'DAY_13', 'ENDED']);
      queued.length = 0;

      await activate(c.tenantId);

      for (let step = 0; step <= 30; step++) {
        const now = at(0.01 + step * 0.5);
        await service.sweep({ now });
        await deliverPending(now);
      }
      const rows = await winLedger(c.tenantId);
      expect(stagesOf(rows)).toEqual(['WELCOME', 'DAY_7', 'DAY_10', 'DAY_13', 'ENDED']);
      expect(rows.every((r: { status: string }) => r.status === 'SENT')).toBe(true);
      // Due on the NEW window's days, not the old ones.
      expect(rows.map((r: { due_at: Date }) => (new Date(r.due_at).getTime() - T0.getTime()) / DAY_MS)).toEqual([
        0, 7, 10, 13, 14,
      ]);
      expect(queued.map((q) => q.variables.stage)).toEqual(['WELCOME', 'REMINDER', 'ENDING', 'ENDING', 'ENDED']);
    },
  );

  runIf(
    'without clearing the old rows the new window would get nothing - the reason the activation clears them',
    async () => {
      const oldStart = at(-60);
      const c = await seedWindowClinic({
        window: { startsAt: oldStart, endsAt: new Date(oldStart.getTime() + 14 * DAY_MS) },
      });
      for (let step = 0; step <= 30; step++) {
        const now = new Date(oldStart.getTime() + (0.01 + step * 0.5) * DAY_MS);
        await service.sweep({ now });
        await deliverPending(now);
      }
      queued.length = 0;
      // Window restarted, ledger left as it was:
      await ds.query(`UPDATE tenants SET trial_started_at = $2, trial_ends_at = $3 WHERE id = $1`, [c.tenantId, T0, at(14)]);
      for (let step = 0; step <= 30; step++) {
        const now = at(0.01 + step * 0.5);
        await service.sweep({ now });
        await deliverPending(now);
      }
      expect(queued).toHaveLength(0);
    },
  );

  runIf(
    'a clinic the activation did not give a window (it holds a paid plan, or a grant) gets no trial messages',
    async () => {
      const c = await seedWindowClinic({ window: null });
      for (let step = 0; step <= 30; step++) {
        const now = at(0.01 + step * 0.5);
        await service.sweep({ now });
        await deliverPending(now);
      }
      expect(await winLedger(c.tenantId)).toHaveLength(0);
    },
  );
});
