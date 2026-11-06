/**
 * OFFLINE integration test — real PostgreSQL, the REAL `TrialFeedbackService`,
 * `TrialEngagementAdminService` and `SubscriptionService.trialBlockReason`.
 *
 * What a mocked repository cannot prove, and this does: the feedback upsert
 * under `UQ_trial_feedback_subscription` (including concurrent submissions),
 * tenant isolation of every owner query, the `messageId` ownership check, the
 * trial-eligibility history count (cancelled and soft-deleted rows), and the
 * admin read model's SQL (DISTINCT ON latest message, FILTER counts, literal
 * LIKE search, paging).
 *
 * Runs against a throwaway DB created from DATABASE_URL. Skips cleanly if the DB
 * is unreachable.
 *
 * Run: npx jest --config test/jest-integration.json test/integration/trial-owner-api.int-spec.ts
 */
import 'dotenv/config';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { Client } from 'pg';
import { DataSource } from 'typeorm';

import { Subscription } from '../../src/entities/SaaS-Core/Subscription';
import { SubscriptionPlan } from '../../src/entities/SaaS-Core/SubscriptionPlan';
import { ErrorCode } from '../../src/common/errors';
import { SettingKey } from '../../src/modules/platform/settings.registry';
import { SubscriptionService } from '../../src/modules/subscription-billing/subscription.service';
import { TrialEngagementAdminService } from '../../src/modules/subscription-billing/trial-engagement-admin.service';
import { TrialFeedbackService } from '../../src/modules/subscription-billing/trial-feedback.service';
import { DAY_MS } from '../../src/modules/subscription-billing/trial-engagement.schedule';
import { trialMessageEmailKey } from '../../src/modules/subscription-billing/trial-engagement-keys';

const TEST_DB =
  process.env.INTEGRATION_TEST_DB_TRIAL_API ?? 'ziyarati_inttest_trial_api';
const BASE = process.env.DATABASE_URL ?? '';
const adminUrl = BASE.replace(/\/[^/?]+(\?|$)/, '/postgres$1');
const testUrl = BASE.replace(/\/[^/?]+(\?|$)/, `/${TEST_DB}$1`);

let ds: DataSource;
let available = false;

const T0 = new Date('2026-06-01T08:00:00.000Z');
const at = (days: number) => new Date(T0.getTime() + days * DAY_MS);

const flags = { enabled: true, paid: true, interval: 4 };
const settings = {
  getTyped: async (key: SettingKey) => {
    if (key === SettingKey.TRIAL_MESSAGES_ENABLED) return flags.enabled;
    if (key === SettingKey.TRIAL_DURATION_DAYS) return 14;
    return flags.interval;
  },
};
const billingMode = { isPaidMode: async () => flags.paid };

let feedback: TrialFeedbackService;
let admin: TrialEngagementAdminService;
let subscriptions: SubscriptionService;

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

interface TrialOpts {
  name?: string;
  slug?: string;
  status?: string;
  subDeleted?: boolean;
  tenantDeleted?: boolean;
  startsAt?: Date;
  durationDays?: number;
  noSubscription?: boolean;
}

async function seedClinic(o: TrialOpts = {}) {
  const n = randomUUID().slice(0, 8);
  const tenantId = await insert('tenants', {
    name: o.name ?? `Clinic ${n}`,
    slug: o.slug ?? `clinic-${n}`,
    contact_email: `owner-${n}@clinic.test`,
    deleted_at: o.tenantDeleted ? new Date() : null,
  });
  const userId = await insert('users', {
    tenantId,
    email: `owner-${n}@clinic.test`,
    full_name: `Owner ${n}`,
  });
  let subId: string | null = null;
  if (!o.noSubscription) {
    const startsAt = o.startsAt ?? T0;
    subId = await insert('subscriptions', {
      tenantId,
      planId,
      status: o.status ?? 'TRIAL',
      starts_at: startsAt,
      ends_at: new Date(startsAt.getTime() + (o.durationDays ?? 14) * DAY_MS),
      deleted_at: o.subDeleted ? new Date() : null,
    });
  }
  return { tenantId, userId, subId: subId as string };
}

async function seedMessage(
  c: { tenantId: string; subId: string },
  over: {
    stage?: string;
    sequence?: number;
    status?: string;
    inApp?: string;
    email?: string;
    dueAt?: Date;
  } = {},
) {
  const [row] = await ds.query(
    `INSERT INTO trial_engagement_messages
       (tenant_id, subscription_id, stage, sequence, due_at, trial_ends_at, status, in_app_status, email_status, processed_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9, now()) RETURNING id`,
    [
      c.tenantId,
      c.subId,
      over.stage ?? 'WELCOME',
      over.sequence ?? 0,
      over.dueAt ?? T0,
      at(14),
      over.status ?? 'SENT',
      over.inApp ?? 'CREATED',
      over.email ?? 'QUEUED',
    ],
  );
  return row.id as string;
}

const feedbackRows = (subId: string) =>
  ds.query(`SELECT * FROM trial_feedback WHERE subscription_id = $1`, [subId]);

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

  planId = await insert('subscription_plans', { name: 'Pro' });
  feedback = new TrialFeedbackService(ds);
  admin = new TrialEngagementAdminService(
    ds,
    settings as never,
    billingMode as never,
  );
  subscriptions = new SubscriptionService(
    ds.getRepository(Subscription),
    ds.getRepository(SubscriptionPlan),
    {} as never,
    { invalidate: jest.fn() } as never,
    settings as never,
    { emit: jest.fn() } as never,
    { get: () => undefined } as never,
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
      'Trial owner API integration test skipped (no DB):',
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
  flags.interval = 4;
  if (!available) return;
  await ds.query(`DELETE FROM trial_feedback`);
  await ds.query(`DELETE FROM trial_engagement_messages`);
  await ds.query(`DELETE FROM email_logs`);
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

describe('trial eligibility (SubscriptionService.trialBlockReason)', () => {
  runIf('a clinic with no subscription history may start a trial', async () => {
    const c = await seedClinic({ noSubscription: true });
    expect(await subscriptions.trialBlockReason(c.tenantId)).toBeNull();
    expect(await subscriptions.getTrialEligibility(c.tenantId)).toEqual({
      eligible: true,
      durationDays: 14,
      reason: null,
      // Additive field: only populated while the automatic trial is running.
      trialEndsAt: null,
    });
  });

  runIf('free mode blocks it, whatever the history', async () => {
    flags.paid = false;
    const c = await seedClinic({ noSubscription: true });
    expect(await subscriptions.trialBlockReason(c.tenantId)).toBe('FREE_MODE');
  });

  runIf(
    'a live subscription (trial or paid) is ALREADY_SUBSCRIBED',
    async () => {
      // "Live" depends on the clock: a trial past its `ends_at` has ended for
      // good (`endedForGood`) and is no longer a subscription, so these rows
      // start now rather than at the fixed T0 used by the engagement fixtures.
      const trial = await seedClinic({ startsAt: new Date() });
      const paid = await seedClinic({
        status: 'ACTIVE',
        startsAt: new Date(),
        durationDays: 30,
      });
      expect(await subscriptions.trialBlockReason(trial.tenantId)).toBe(
        'ALREADY_SUBSCRIBED',
      );
      expect(await subscriptions.trialBlockReason(paid.tenantId)).toBe(
        'ALREADY_SUBSCRIBED',
      );
    },
  );

  runIf(
    'a trial that has run out is not a live subscription: it is closed, and the clinic has used its trial',
    async () => {
      // Seeded at T0 (2026-06-01) with 14 days: long over by the real clock.
      const ended = await seedClinic();
      expect(await subscriptions.trialBlockReason(ended.tenantId)).toBe(
        'TRIAL_USED',
      );
      const [row] = await ds.query(
        `SELECT status FROM subscriptions WHERE id = $1`,
        [ended.subId],
      );
      expect(row.status).toBe('CANCELLED');
    },
  );

  runIf(
    'FIN-005: a cancelled or soft-deleted past subscription means the trial is used',
    async () => {
      const cancelled = await seedClinic({ status: 'CANCELLED' });
      const deleted = await seedClinic({ subDeleted: true });
      expect(await subscriptions.trialBlockReason(cancelled.tenantId)).toBe(
        'TRIAL_USED',
      );
      expect(await subscriptions.trialBlockReason(deleted.tenantId)).toBe(
        'TRIAL_USED',
      );
    },
  );

  runIf(
    "another clinic's history never leaks into this clinic's answer",
    async () => {
      await seedClinic();
      const fresh = await seedClinic({ noSubscription: true });
      expect(await subscriptions.trialBlockReason(fresh.tenantId)).toBeNull();
    },
  );
});

describe('owner trial feedback (TrialFeedbackService)', () => {
  runIf(
    'a clinic with no trial sees nothing to answer and cannot submit',
    async () => {
      const c = await seedClinic({ noSubscription: true });
      expect(await feedback.get(c.tenantId, at(1))).toEqual({
        trial: null,
        feedback: null,
        canSubmit: false,
      });
      await expect(
        feedback.submit(c.tenantId, c.userId, { rating: 5 }),
      ).rejects.toMatchObject({
        code: ErrorCode.CONFLICT,
      });
    },
  );

  runIf(
    "stores the answer for the clinic's own trial and reports server-computed days left",
    async () => {
      const c = await seedClinic();
      const view = await feedback.submit(
        c.tenantId,
        c.userId,
        { rating: 4, comment: 'Nice' },
        at(4),
      );
      expect(view.canSubmit).toBe(true);
      expect(view.trial?.daysRemaining).toBe(10);
      expect(view.feedback).toMatchObject({ rating: 4, comment: 'Nice' });
      const [row] = await feedbackRows(c.subId);
      expect(row).toMatchObject({
        tenant_id: c.tenantId,
        subscription_id: c.subId,
        submitted_by_user_id: c.userId,
        rating: 4,
      });
    },
  );

  runIf(
    'a second submission UPDATES the one answer — never a second row',
    async () => {
      const c = await seedClinic();
      await feedback.submit(c.tenantId, c.userId, {
        rating: 2,
        comment: 'Slow',
      });
      await feedback.submit(c.tenantId, c.userId, { rating: 5 });
      const rows = await feedbackRows(c.subId);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ rating: 5, comment: null });
    },
  );

  runIf('five concurrent submissions still leave exactly one row', async () => {
    const c = await seedClinic();
    await Promise.all(
      [1, 2, 3, 4, 5].map((rating) =>
        feedback.submit(c.tenantId, c.userId, { rating }),
      ),
    );
    expect(await feedbackRows(c.subId)).toHaveLength(1);
  });

  runIf(
    "tenant isolation: B can neither see nor overwrite A's answer",
    async () => {
      const a = await seedClinic();
      const b = await seedClinic();
      await feedback.submit(a.tenantId, a.userId, {
        rating: 1,
        comment: 'A only',
      });

      expect((await feedback.get(b.tenantId)).feedback).toBeNull();
      await feedback.submit(b.tenantId, b.userId, { rating: 5 });

      const [rowA] = await feedbackRows(a.subId);
      const [rowB] = await feedbackRows(b.subId);
      expect(rowA).toMatchObject({
        tenant_id: a.tenantId,
        rating: 1,
        comment: 'A only',
      });
      expect(rowB).toMatchObject({ tenant_id: b.tenantId, rating: 5 });
    },
  );

  runIf(
    "messageId: kept for the clinic's own message, ignored for anyone else's or an unknown id",
    async () => {
      const a = await seedClinic();
      const b = await seedClinic();
      const own = await seedMessage(a);
      const foreign = await seedMessage(b);

      await feedback.submit(a.tenantId, a.userId, {
        rating: 3,
        messageId: foreign,
      });
      expect((await feedbackRows(a.subId))[0].source_message_id).toBeNull();

      await feedback.submit(a.tenantId, a.userId, {
        rating: 3,
        messageId: randomUUID(),
      });
      expect((await feedbackRows(a.subId))[0].source_message_id).toBeNull();

      await feedback.submit(a.tenantId, a.userId, {
        rating: 3,
        messageId: own,
      });
      expect((await feedbackRows(a.subId))[0].source_message_id).toBe(own);

      // a later update without a messageId does not wipe the recorded source
      await feedback.submit(a.tenantId, a.userId, { rating: 4 });
      expect((await feedbackRows(a.subId))[0].source_message_id).toBe(own);
    },
  );

  runIf(
    'after the trial ends the answer stays readable, but a new one is refused',
    async () => {
      const c = await seedClinic();
      await feedback.submit(c.tenantId, c.userId, {
        rating: 5,
        comment: 'Upgrading',
      });
      await ds.query(
        `UPDATE subscriptions SET status = 'ACTIVE' WHERE id = $1`,
        [c.subId],
      );

      const view = await feedback.get(c.tenantId);
      expect(view).toMatchObject({ trial: null, canSubmit: false });
      expect(view.feedback).toMatchObject({ rating: 5, comment: 'Upgrading' });
      await expect(
        feedback.submit(c.tenantId, c.userId, { rating: 1 }),
      ).rejects.toMatchObject({
        code: ErrorCode.CONFLICT,
      });
    },
  );

  runIf('a soft-deleted trial is not a trial', async () => {
    const c = await seedClinic({ subDeleted: true });
    expect((await feedback.get(c.tenantId)).canSubmit).toBe(false);
  });
});

describe('admin read model (TrialEngagementAdminService)', () => {
  runIf(
    'lists only live TRIAL subscriptions of live clinics, soonest end first',
    async () => {
      const later = await seedClinic({ durationDays: 14 });
      const sooner = await seedClinic({ durationDays: 7 });
      await seedClinic({ status: 'ACTIVE' });
      await seedClinic({ subDeleted: true });
      await seedClinic({ tenantDeleted: true });

      const page = await admin.listTrials({ page: 1, limit: 25 }, at(1));
      expect(page.total).toBe(2);
      expect(page.data.map((r) => r.subscriptionId)).toEqual([
        sooner.subId,
        later.subId,
      ]);
      expect(page.data[0]).toMatchObject({
        planName: 'Pro',
        durationDays: 7,
        daysRemaining: 6,
        lastMessage: null,
        messagesSent: 0,
        rating: null,
      });
      expect(page.serverNow).toEqual(at(1));
    },
  );

  runIf(
    'shows the latest message with both channels, the provider outcome, counts and the rating',
    async () => {
      const c = await seedClinic();
      const welcome = await seedMessage(c, {
        stage: 'WELCOME',
        sequence: 0,
        dueAt: at(0),
      });
      const followUp = await seedMessage(c, {
        stage: 'FOLLOW_UP',
        sequence: 1,
        dueAt: at(4),
        status: 'FAILED',
        inApp: 'CREATED',
        email: 'FAILED',
      });
      await insert('email_logs', {
        tenant_id: c.tenantId,
        template: 'trial_engagement',
        idempotency_key: trialMessageEmailKey(followUp),
        status: 'FAILED',
      });
      await insert('email_logs', {
        tenant_id: c.tenantId,
        template: 'trial_engagement',
        idempotency_key: trialMessageEmailKey(welcome),
        status: 'SENT',
      });
      await feedback.submit(c.tenantId, c.userId, { rating: 3 });

      const [row] = (await admin.listTrials({ page: 1, limit: 25 }, at(5)))
        .data;
      expect(row.lastMessage).toMatchObject({
        id: followUp,
        stage: 'FOLLOW_UP',
        sequence: 1,
        status: 'FAILED',
        inAppStatus: 'CREATED',
        emailStatus: 'FAILED',
        emailDelivery: 'FAILED',
      });
      expect(row.messagesSent).toBe(1);
      expect(row.messagesFailed).toBe(1);
      expect(row.rating).toBe(3);
      // 14-day trial, I=4: d8 follow-up is the next one after d4
      expect(row.nextMessage).toMatchObject({
        stage: 'FOLLOW_UP',
        sequence: 2,
      });
      expect(row.nextMessage?.dueAt).toEqual(at(8));
    },
  );

  runIf(
    'no "next message" while messaging is off, and the page says why',
    async () => {
      await seedClinic();
      flags.enabled = false;
      const page = await admin.listTrials({ page: 1, limit: 25 }, at(1));
      expect(page.messagingActive).toBe(false);
      expect(page.data[0].nextMessage).toBeNull();
      flags.enabled = true;
      flags.paid = false;
      expect(
        (await admin.listTrials({ page: 1, limit: 25 }, at(1))).messagingActive,
      ).toBe(false);
    },
  );

  runIf(
    'search matches name or slug and treats % and _ literally',
    async () => {
      const plain = await seedClinic({ name: 'Noor Clinic', slug: 'noor' });
      const pct = await seedClinic({
        name: 'Care 100% Dental',
        slug: 'care-dental',
      });
      const us = await seedClinic({ name: 'Under_score', slug: 'under-score' });
      const ids = async (search: string) =>
        (
          await admin.listTrials({ search, page: 1, limit: 25 }, at(1))
        ).data.map((r) => r.subscriptionId);

      expect(await ids('noor')).toEqual([plain.subId]);
      expect(await ids('DENTAL')).toEqual([pct.subId]); // case-insensitive, name or slug
      expect(await ids('%')).toEqual([pct.subId]); // not "match everything"
      expect(await ids('_')).toEqual([us.subId]); // not "any single character"
      expect(await ids('no-such-clinic')).toEqual([]);
    },
  );

  runIf(
    'pages without gaps or repeats, with the total on every page',
    async () => {
      for (let i = 0; i < 5; i++) await seedClinic({ durationDays: 10 + i });
      const p1 = await admin.listTrials({ page: 1, limit: 2 }, at(1));
      const p2 = await admin.listTrials({ page: 2, limit: 2 }, at(1));
      const p3 = await admin.listTrials({ page: 3, limit: 2 }, at(1));
      expect([p1.total, p2.total, p3.total]).toEqual([5, 5, 5]);
      const seen = [...p1.data, ...p2.data, ...p3.data].map(
        (r) => r.subscriptionId,
      );
      expect(new Set(seen).size).toBe(5);
      expect(p3.data).toHaveLength(1);
    },
  );

  runIf(
    'feedback list: newest first, filter by rating, summary covers every answer',
    async () => {
      const a = await seedClinic();
      const b = await seedClinic();
      const c = await seedClinic();
      await feedback.submit(a.tenantId, a.userId, {
        rating: 5,
        comment: 'Great',
      });
      await feedback.submit(b.tenantId, b.userId, { rating: 3 });
      await feedback.submit(c.tenantId, c.userId, { rating: 5 });

      const all = await admin.listFeedback({ page: 1, limit: 25 });
      expect(all.total).toBe(3);
      expect(all.data[0].tenant.id).toBe(c.tenantId); // newest first
      expect(all.summary).toEqual({
        count: 3,
        average: 4.33,
        byRating: [0, 0, 1, 0, 2],
      });

      const fives = await admin.listFeedback({ rating: 5, page: 1, limit: 25 });
      expect(fives.total).toBe(2);
      expect(fives.data.every((r) => r.rating === 5)).toBe(true);
      // the headline summary does not shrink with the filter
      expect(fives.summary.count).toBe(3);
    },
  );

  runIf(
    'an empty system returns empty pages and a null average, not errors',
    async () => {
      expect(
        await admin.listTrials({ page: 1, limit: 25 }, at(1)),
      ).toMatchObject({ data: [], total: 0 });
      expect(await admin.listFeedback({ page: 1, limit: 25 })).toMatchObject({
        data: [],
        total: 0,
        summary: { count: 0, average: null, byRating: [0, 0, 0, 0, 0] },
      });
    },
  );
});
