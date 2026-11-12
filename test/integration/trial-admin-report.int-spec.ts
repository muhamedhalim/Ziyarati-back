/**
 * OFFLINE integration test — real PostgreSQL, the REAL `TrialEngagementAdminService`.
 *
 * SCOPE: subscription audit 2026-11-11, Phase 3 (SUB-10). The super-admin report
 * used to read `subscriptions.status = 'TRIAL'` only, so the automatic clinic
 * trial (`tenants.trial_*`, no subscription row) was invisible, and it showed
 * only the LAST message with no send time, provider id or cancel reason. This
 * file proves, against real Postgres, that:
 *   - the trials list contains both kinds, without duplicating or mis-listing a
 *     clinic that already converted;
 *   - the message log returns every message with its real outcome and every
 *     filter narrows it, with a summary over the whole filtered set.
 *
 * Runs against a throwaway DB created from DATABASE_URL (without it the suite
 * passes vacuously — check the run took seconds, not milliseconds).
 *
 * Run: npx jest --config test/jest-integration.json test/integration/trial-admin-report.int-spec.ts
 */
import 'dotenv/config';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { Client } from 'pg';
import { DataSource } from 'typeorm';

import { SettingKey } from '../../src/modules/platform/settings.registry';
import { TrialEngagementAdminService } from '../../src/modules/subscription-billing/trial-engagement-admin.service';
import { DAY_MS } from '../../src/modules/subscription-billing/trial-engagement.schedule';
import { trialMessageEmailKey } from '../../src/modules/subscription-billing/trial-engagement-keys';

const TEST_DB =
  process.env.INTEGRATION_TEST_DB_TRIAL_ADMIN ?? 'ziyarati_inttest_trial_admin';
const BASE = process.env.DATABASE_URL ?? '';
const adminUrl = BASE.replace(/\/[^/?]+(\?|$)/, '/postgres$1');
const testUrl = BASE.replace(/\/[^/?]+(\?|$)/, `/${TEST_DB}$1`);

let ds: DataSource;
let available = false;
let admin: TrialEngagementAdminService;
let planId: string;

const T0 = new Date('2026-06-01T08:00:00.000Z');
const at = (days: number) => new Date(T0.getTime() + days * DAY_MS);

const flags = { enabled: true, paid: true };
const settings = {
  getTyped: async (key: SettingKey) =>
    key === SettingKey.TRIAL_MESSAGES_ENABLED ? flags.enabled : 4,
};
const billingMode = { isPaidMode: async () => flags.paid };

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

interface ClinicOpts {
  name?: string;
  slug?: string;
  window?: { startsAt: Date; endsAt: Date } | null;
  subscription?: 'TRIAL' | 'ACTIVE' | null;
  deleted?: boolean;
}

/** A clinic; by default on the AUTOMATIC trial (window on the tenant, no subscription). */
async function seedClinic(o: ClinicOpts = {}) {
  const n = randomUUID().slice(0, 8);
  const window =
    o.window === undefined ? { startsAt: T0, endsAt: at(14) } : o.window;
  const tenantId = await insert('tenants', {
    name: o.name ?? `Clinic ${n}`,
    slug: o.slug ?? `clinic-${n}`,
    contact_email: `owner-${n}@clinic.test`,
    deleted_at: o.deleted ? new Date() : null,
    trial_started_at: window?.startsAt ?? null,
    trial_ends_at: window?.endsAt ?? null,
  });
  let subId: string | null = null;
  if (o.subscription) {
    subId = await insert('subscriptions', {
      tenantId,
      planId,
      status: o.subscription,
      starts_at: T0,
      ends_at: at(14),
      deleted_at: null,
    });
  }
  return { tenantId, subId };
}

interface MsgOpts {
  stage?: string;
  status?: string;
  inApp?: string;
  email?: string;
  dueAt?: Date;
  subId?: string | null;
  sentAt?: Date | null;
  providerId?: string | null;
  cancelReason?: string | null;
  lastError?: string | null;
  attempts?: number;
}

async function seedMessage(tenantId: string, o: MsgOpts = {}) {
  const [row] = await ds.query(
    `INSERT INTO trial_engagement_messages
       (tenant_id, subscription_id, stage, sequence, due_at, trial_ends_at, status,
        in_app_status, email_status, processed_at, sent_at, provider_message_id,
        cancel_reason, last_error, attempts)
     VALUES ($1,$2,$3,0,$4,$5,$6,$7,$8, now(), $9,$10,$11,$12,$13) RETURNING id`,
    [
      tenantId,
      o.subId ?? null,
      o.stage ?? 'WELCOME',
      o.dueAt ?? T0,
      at(14),
      o.status ?? 'SENT',
      o.inApp ?? 'CREATED',
      o.email ?? 'QUEUED',
      o.sentAt ?? null,
      o.providerId ?? null,
      o.cancelReason ?? null,
      o.lastError ?? null,
      o.attempts ?? 1,
    ],
  );
  return row.id as string;
}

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
  planId = await insert('subscription_plans', { name: 'Pro' });
  admin = new TrialEngagementAdminService(
    ds,
    settings as never,
    billingMode as never,
  );
}

beforeAll(async () => {
  if (!BASE) return;
  try {
    await boot();
    available = true;
  } catch (e) {
    console.warn(
      'Trial admin report integration test skipped (no DB):',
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
  flags.enabled = true;
  flags.paid = true;
  if (!available) return;
  await ds.query(`DELETE FROM trial_engagement_messages`);
  await ds.query(`DELETE FROM email_logs`);
  await ds.query(`DELETE FROM subscriptions`);
  // Every test starts with NO clinic in a trial window.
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

const list = (q: Record<string, unknown> = {}, now = at(3)) =>
  admin.listTrials({ page: 1, limit: 25, ...q } as never, now);
const messages = (q: Record<string, unknown> = {}) =>
  admin.listMessages({ page: 1, limit: 25, ...q } as never);

// ═════════════════════════════════════════════════════════════════════════════

describe('trials list — the automatic clinic trial is visible', () => {
  runIf(
    'a clinic on the automatic trial is listed as CLINIC, with its real last message, counts and next slot',
    async () => {
      const c = await seedClinic({ name: 'Noor Window' });
      await seedMessage(c.tenantId, { stage: 'WELCOME', dueAt: T0 });

      const page = await list({}, at(3));
      expect(page.total).toBe(1);
      const [row] = page.data;
      expect(row).toMatchObject({
        kind: 'CLINIC',
        state: 'LIVE',
        subscriptionId: null,
        planName: null,
        tenant: { id: c.tenantId, name: 'Noor Window' },
        daysRemaining: 11,
        messagesSent: 1,
        messagesFailed: 0,
        messagesCancelled: 0,
        rating: null,
      });
      expect(row.lastMessage).toMatchObject({ stage: 'WELCOME', status: 'SENT' });
      // Day 3 → the next owed message is the day-7 reminder.
      expect(row.nextMessage).toMatchObject({ stage: 'DAY_7' });
    },
  );

  runIf(
    'a clinic with no window, a converted clinic and a clinic that ended long ago are NOT listed',
    async () => {
      await seedClinic({ window: null });
      await seedClinic({ subscription: 'ACTIVE' });
      await seedClinic({ window: { startsAt: at(-40), endsAt: at(-26) } });
      await seedClinic({ deleted: true });
      expect((await list()).total).toBe(0);
    },
  );

  runIf(
    'a clinic that has a TRIAL subscription is listed once (as PLAN), never twice',
    async () => {
      const c = await seedClinic({ subscription: 'TRIAL' });
      const page = await list();
      expect(page.total).toBe(1);
      expect(page.data[0]).toMatchObject({
        kind: 'PLAN',
        subscriptionId: c.subId,
        planName: 'Pro',
      });
    },
  );

  runIf(
    'a clinic trial that ended this week stays visible as ENDED, after the live ones',
    async () => {
      const ended = await seedClinic({
        window: { startsAt: at(-16), endsAt: at(-2) },
      });
      const live = await seedClinic({
        window: { startsAt: T0, endsAt: at(14) },
      });
      await seedMessage(ended.tenantId, {
        stage: 'ENDED',
        dueAt: at(-2),
        status: 'FAILED',
        lastError: 'provider down',
      });

      const page = await list({}, at(3));
      expect(page.data.map((r) => r.tenant.id)).toEqual([
        live.tenantId,
        ended.tenantId,
      ]);
      expect(page.data[1]).toMatchObject({
        state: 'ENDED',
        daysRemaining: 0,
        nextMessage: null,
        messagesFailed: 1,
      });
      expect(page.data[1].lastMessage).toMatchObject({
        stage: 'ENDED',
        lastError: 'provider down',
      });
    },
  );

  runIf(
    'the kind filter narrows to one kind and the total follows it',
    async () => {
      await seedClinic();
      await seedClinic({ subscription: 'TRIAL', window: null });
      expect((await list({ kind: 'CLINIC' })).data.map((r) => r.kind)).toEqual([
        'CLINIC',
      ]);
      const plan = await list({ kind: 'PLAN' });
      expect(plan.total).toBe(1);
      expect(plan.data[0].kind).toBe('PLAN');
      expect((await list()).total).toBe(2);
    },
  );

  runIf(
    'when messaging is off a clinic trial shows no next message',
    async () => {
      await seedClinic();
      flags.enabled = false;
      const page = await list();
      expect(page.messagingActive).toBe(false);
      expect(page.data[0].nextMessage).toBeNull();
    },
  );

  runIf(
    'a plan trial and a clinic trial with messages do not borrow each other\'s history',
    async () => {
      const plan = await seedClinic({ subscription: 'TRIAL', window: null });
      const clinic = await seedClinic();
      await seedMessage(plan.tenantId, {
        subId: plan.subId,
        stage: 'FOLLOW_UP',
      });
      await seedMessage(clinic.tenantId, { stage: 'DAY_7', status: 'CANCELLED', cancelReason: 'MISSED' });

      const rows = (await list({}, at(3))).data;
      const p = rows.find((r) => r.kind === 'PLAN')!;
      const w = rows.find((r) => r.kind === 'CLINIC')!;
      expect(p.lastMessage?.stage).toBe('FOLLOW_UP');
      expect(p.messagesCancelled).toBe(0);
      expect(w.lastMessage).toMatchObject({
        stage: 'DAY_7',
        status: 'CANCELLED',
        cancelReason: 'MISSED',
      });
      expect(w.messagesCancelled).toBe(1);
    },
  );
});

describe('message log — every message with its real outcome', () => {
  runIf(
    'returns send time, provider id, cancel reason, failure reason, attempts and the provider status from email_logs',
    async () => {
      const c = await seedClinic();
      const sentAt = at(0.01);
      const sent = await seedMessage(c.tenantId, {
        stage: 'WELCOME',
        sentAt,
        providerId: 'ses-abc-123',
      });
      await insert('email_logs', {
        idempotency_key: trialMessageEmailKey(sent),
        status: 'SENT',
      });
      await seedMessage(c.tenantId, {
        stage: 'DAY_7',
        dueAt: at(7),
        status: 'CANCELLED',
        email: 'PENDING',
        inApp: 'PENDING',
        cancelReason: 'MISSED',
      });
      await seedMessage(c.tenantId, {
        stage: 'DAY_10',
        dueAt: at(10),
        status: 'FAILED',
        email: 'FAILED',
        lastError: 'mailbox full',
        attempts: 5,
      });

      const page = await messages();
      expect(page.total).toBe(3);
      // Newest due first.
      expect(page.data.map((m) => m.stage)).toEqual([
        'DAY_10',
        'DAY_7',
        'WELCOME',
      ]);
      const [failed, cancelled, ok] = page.data;
      expect(ok).toMatchObject({
        kind: 'CLINIC',
        subscriptionId: null,
        status: 'SENT',
        emailStatus: 'QUEUED',
        emailDelivery: 'SENT',
        providerMessageId: 'ses-abc-123',
        cancelReason: null,
        tenant: { id: c.tenantId },
      });
      expect(new Date(ok.sentAt as Date).getTime()).toBe(sentAt.getTime());
      expect(cancelled).toMatchObject({
        status: 'CANCELLED',
        cancelReason: 'MISSED',
        emailDelivery: null,
        sentAt: null,
      });
      expect(failed).toMatchObject({
        status: 'FAILED',
        lastError: 'mailbox full',
        attempts: 5,
      });
    },
  );

  runIf(
    'a bounced email is reported as bounced, not as sent',
    async () => {
      const c = await seedClinic();
      const id = await seedMessage(c.tenantId, { email: 'BOUNCED' });
      await insert('email_logs', {
        idempotency_key: trialMessageEmailKey(id),
        status: 'BOUNCED',
      });
      const [m] = (await messages()).data;
      expect(m.emailStatus).toBe('BOUNCED');
      expect(m.emailDelivery).toBe('BOUNCED');
    },
  );

  runIf(
    'plan-trial messages are in the same log, marked PLAN with their subscription',
    async () => {
      const p = await seedClinic({ subscription: 'TRIAL', window: null });
      await seedMessage(p.tenantId, { subId: p.subId, stage: 'FOLLOW_UP' });
      const [m] = (await messages()).data;
      expect(m).toMatchObject({ kind: 'PLAN', subscriptionId: p.subId });
    },
  );

  describe('filters', () => {
    runIf('stage, status, email and in-app status, kind', async () => {
      const a = await seedClinic();
      const b = await seedClinic({ subscription: 'TRIAL', window: null });
      await seedMessage(a.tenantId, { stage: 'WELCOME' });
      await seedMessage(a.tenantId, {
        stage: 'DAY_7',
        dueAt: at(7),
        status: 'FAILED',
        email: 'FAILED',
        inApp: 'CREATED',
      });
      await seedMessage(a.tenantId, {
        stage: 'DAY_10',
        dueAt: at(10),
        status: 'CANCELLED',
        email: 'SKIPPED_SUPPRESSED',
        inApp: 'MUTED',
      });
      await seedMessage(b.tenantId, { subId: b.subId, stage: 'FINAL' });

      const stages = async (q: Record<string, unknown>) =>
        (await messages(q)).data.map((m) => m.stage).sort();
      expect(await stages({ stage: 'DAY_7' })).toEqual(['DAY_7']);
      expect(await stages({ status: 'FAILED' })).toEqual(['DAY_7']);
      expect(await stages({ status: 'CANCELLED' })).toEqual(['DAY_10']);
      expect(await stages({ emailStatus: 'SKIPPED_SUPPRESSED' })).toEqual([
        'DAY_10',
      ]);
      expect(await stages({ inAppStatus: 'MUTED' })).toEqual(['DAY_10']);
      expect(await stages({ kind: 'PLAN' })).toEqual(['FINAL']);
      expect(await stages({ kind: 'CLINIC' })).toEqual([
        'DAY_10',
        'DAY_7',
        'WELCOME',
      ]);
      expect(await stages({ status: 'FAILED', kind: 'PLAN' })).toEqual([]);
    });

    runIf('one clinic by id, or by a literal name search', async () => {
      const a = await seedClinic({ name: 'Noor Clinic', slug: 'noor' });
      const b = await seedClinic({ name: 'Under_score', slug: 'under-score' });
      const c = await seedClinic({ name: 'UnderXscore', slug: 'underx' });
      for (const x of [a, b, c]) await seedMessage(x.tenantId);

      const owners = async (q: Record<string, unknown>) =>
        (await messages(q)).data.map((m) => m.tenant.id).sort();
      expect(await owners({ tenantId: a.tenantId })).toEqual([a.tenantId]);
      expect(await owners({ search: 'NOOR' })).toEqual([a.tenantId]);
      // `_` is matched literally, not as "any character".
      expect(await owners({ search: 'Under_score' })).toEqual([b.tenantId]);
      expect(await owners({ search: 'nothing' })).toEqual([]);
    });

    runIf('a due-date range is inclusive at both ends', async () => {
      const c = await seedClinic();
      await seedMessage(c.tenantId, { stage: 'WELCOME', dueAt: at(0) });
      await seedMessage(c.tenantId, { stage: 'DAY_7', dueAt: at(7) });
      await seedMessage(c.tenantId, { stage: 'DAY_10', dueAt: at(10) });

      const stages = async (q: Record<string, unknown>) =>
        (await messages(q)).data.map((m) => m.stage).sort();
      expect(
        await stages({ from: at(7).toISOString(), to: at(10).toISOString() }),
      ).toEqual(['DAY_10', 'DAY_7']);
      expect(await stages({ from: at(8).toISOString() })).toEqual(['DAY_10']);
      expect(await stages({ to: at(6).toISOString() })).toEqual(['WELCOME']);
    });

    runIf('a range whose start is after its end is rejected, not silently empty', async () => {
      await expect(
        messages({ from: at(10).toISOString(), to: at(1).toISOString() }),
      ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
    });
  });

  runIf(
    'the summary counts the WHOLE filtered set, not the page; paging has no gaps or repeats',
    async () => {
      const c = await seedClinic();
      const ids: string[] = [];
      for (let i = 0; i < 5; i++) {
        ids.push(
          await seedMessage(c.tenantId, {
            stage: ['WELCOME', 'DAY_7', 'DAY_10', 'DAY_13', 'ENDED'][i],
            dueAt: at(i),
            status: i < 3 ? 'SENT' : 'FAILED',
            email: i < 3 ? 'SENT' : 'FAILED',
          }),
        );
      }
      const p1 = await messages({ limit: 2, page: 1 });
      const p2 = await messages({ limit: 2, page: 2 });
      const p3 = await messages({ limit: 2, page: 3 });
      expect([p1.total, p2.total, p3.total]).toEqual([5, 5, 5]);
      expect(p1.summary).toEqual({
        byStatus: { SENT: 3, FAILED: 2 },
        byEmailStatus: { SENT: 3, FAILED: 2 },
      });
      const seen = [...p1.data, ...p2.data, ...p3.data].map((m) => m.id);
      expect(new Set(seen).size).toBe(5);
      expect(seen.sort()).toEqual([...ids].sort());
      // The summary follows the filter.
      const failedOnly = await messages({ status: 'FAILED' });
      expect(failedOnly.summary.byStatus).toEqual({ FAILED: 2 });
    },
  );

  runIf('an empty ledger returns an empty page, not an error', async () => {
    expect(await messages()).toMatchObject({
      data: [],
      total: 0,
      summary: { byStatus: {}, byEmailStatus: {} },
    });
  });
});
