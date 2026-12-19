/**
 * OFFLINE integration test — real PostgreSQL, the REAL `TrialUsageService` and the
 * REAL `InvoiceSettlementService` activation hook.
 *
 * SCOPE: subscription audit 2026-11-11, Phase 5 (SUB-04 / SUB-13, decision D3).
 * Leaving the free trial costs the plan price PLUS what the trial used above the
 * plan's limits, itemised, never reset. Proven here against real rows:
 *   - the quote is derived from the clinic's own records (never a client number);
 *   - metered usage is the LOWER of the platform meter and the exact in-window
 *     figure (never overcharge); capacity over the plan is never charged (the
 *     activation gate blocks it), though older invoices that did still settle;
 *   - another clinic's rows never leak in; the trial is billed once;
 *   - the lines must add up to the invoice;
 *   - paying the INITIAL invoice closes the running trial and grants the paid
 *     capacity exactly once.
 *
 * Needs DATABASE_URL (without it the suite passes vacuously — check it took
 * seconds, not milliseconds).
 *
 * Run: npx jest --config test/jest-integration.json test/integration/trial-activation-quote.int-spec.ts
 */
import 'dotenv/config';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { Client } from 'pg';
import { DataSource } from 'typeorm';

import { SettingKey } from '../../src/modules/platform/settings.registry';
import {
  TrialUsageService,
  type ActivationQuote,
} from '../../src/modules/subscription-billing/trial-usage.service';
import { TenantTrialService } from '../../src/modules/subscription-billing/tenant-trial.service';
import { InvoiceSettlementService } from '../../src/modules/subscription-billing/invoice-settlement.service';
import { PlanFitService } from '../../src/modules/subscription-billing/plan-fit.service';
import { TenantEntitlementLedgerService } from '../../src/modules/subscription-billing/tenant-entitlement-ledger.service';
import {
  insertInvoiceLines,
  listInvoiceLines,
} from '../../src/modules/subscription-billing/invoice-lines';
import { SubscriptionPlan } from '../../src/entities/SaaS-Core/SubscriptionPlan';
import { Tenant } from '../../src/entities/SaaS-Core/Tenant';

const TEST_DB =
  process.env.INTEGRATION_TEST_DB_ACTIVATION ?? 'ziyarati_inttest_activation';
const BASE = process.env.DATABASE_URL ?? '';
const adminUrl = BASE.replace(/\/[^/?]+(\?|$)/, '/postgres$1');
const testUrl = BASE.replace(/\/[^/?]+(\?|$)/, `/${TEST_DB}$1`);

const DAY = 86_400_000;
const T0 = new Date('2026-11-01T08:00:00.000Z');
const at = (days: number) => new Date(T0.getTime() + days * DAY);
const NOW = at(10); // mid-trial

let ds: DataSource;
let available = false;
let usage: TrialUsageService;
let tenantTrial: TenantTrialService;
let ledger: TenantEntitlementLedgerService;

const settings = {
  getTyped: async (key: SettingKey) =>
    key === SettingKey.DEFAULT_CURRENCY ? 'SAR' : 14,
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

async function seedClinic(
  window: { startsAt: Date; endsAt: Date } | null = {
    startsAt: T0,
    endsAt: at(14),
  },
) {
  const n = randomUUID().slice(0, 8);
  return insert('tenants', {
    name: `Clinic ${n}`,
    slug: `clinic-${n}`,
    contact_email: `owner-${n}@clinic.test`,
    deleted_at: null,
    trial_started_at: window?.startsAt ?? null,
    trial_ends_at: window?.endsAt ?? null,
  });
}

async function seedPlan(
  over: Record<string, unknown> = {},
): Promise<SubscriptionPlan> {
  const id = await insert('subscription_plans', {
    name: `Plan ${randomUUID().slice(0, 6)}`,
    price: '100.00',
    ...over,
  });
  return ds.getRepository(SubscriptionPlan).findOneByOrFail({ id });
}

async function price(
  itemKey: string,
  unitSize: number,
  unitPriceMinor: number,
  currency = 'SAR',
  kind = 'credit',
) {
  await ds.query(
    `INSERT INTO resource_price_catalog (item_key, kind, unit_label, unit_size, unit_price_minor, currency, is_active)
     VALUES ($1,$2,'unit',$3,$4,$5,true)
     ON CONFLICT (item_key) DO UPDATE SET unit_size=$3, unit_price_minor=$4, currency=$5, is_active=true`,
    [itemKey, kind, unitSize, unitPriceMinor, currency],
  );
}

async function meter(
  tenantId: string,
  period: string,
  cols: Record<string, number>,
) {
  await ds.query(
    `INSERT INTO subscription_usage (tenant_id, subscription_id, period_month, ai_tokens_used, whatsapp_messages_used, appointments_used, campaigns_used)
     VALUES ($1, NULL, $2, $3, $4, $5, $6)`,
    [tenantId, period, cols.ai ?? 0, cols.wa ?? 0, cols.appt ?? 0, cols.camp ?? 0],
  );
}

// The AI plan meter counts the usage LEDGER (`ai_cost_entries`, clinic-owned rows),
// which is what TrialUsageService sums, not the reply-only `ai_messages.tokens_used`.
async function aiMessage(tenantId: string, tokens: number, createdAt: Date) {
  await ds.query(
    `INSERT INTO ai_cost_entries (tenant_id, idempotency_key, request_kind, provider, model, feature, route, channel,
       input_tokens, output_tokens, embedding_tokens, success, pricing_status, cost_owner, created_at)
     VALUES ($1,$2,'CHAT','openai','gpt-5.6-luna','whatsapp_chat','r','WHATSAPP',$3,0,0,true,'PRICED','CLINIC',$4)`,
    [tenantId, randomUUID(), tokens, createdAt],
  );
}

async function customers(tenantId: string, n: number, createdAt: Date) {
  for (let i = 0; i < n; i++)
    await insert('customers', { tenantId, deleted_at: null, created_at: createdAt });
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
  tenantTrial = new TenantTrialService(ds, settings as never);
  usage = new TrialUsageService(ds, tenantTrial, settings as never);
  ledger = new TenantEntitlementLedgerService(ds);
}

beforeAll(async () => {
  if (!BASE) return;
  try {
    await boot();
    available = true;
  } catch (e) {
    console.warn(
      'Activation quote integration test skipped (no DB):',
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
  if (!available) return;
  await ds.query(`DELETE FROM resource_price_catalog`);
});

const it_ = (name: string, fn: () => Promise<void>) =>
  it(name, async () => {
    if (!available) return;
    await fn();
  });

describe('activation quote — real database', () => {
  it_('a clinic with no trial window pays the plan price alone', async () => {
    const t = await seedClinic(null);
    const plan = await seedPlan();
    const q = await usage.quote(t, plan, NOW);
    expect(q.overageSkipped).toBe('NO_TRIAL');
    expect(q.trial).toBeNull();
    expect(q.totalMinor).toBe(10000);
    expect(q.lines).toEqual([]);
  });

  it_('a free plan has no overage to charge', async () => {
    const t = await seedClinic();
    const plan = await seedPlan({ price: '0.00', max_appointments: 1 });
    await meter(t, '2026-11', { appt: 500 });
    const q = await usage.quote(t, plan, NOW);
    expect(q.overageSkipped).toBe('FREE_PLAN');
    expect(q.totalMinor).toBe(0);
  });

  it_('a clinic within every limit pays the plan price only', async () => {
    const t = await seedClinic();
    const plan = await seedPlan({ max_ai_tokens: 10_000, max_customers: 10 });
    await price('AI_TOKENS', 1000, 500);
    await aiMessage(t, 4000, at(2));
    await customers(t, 3, at(2));
    const q = await usage.quote(t, plan, NOW);
    expect(q.overageSkipped).toBeNull();
    expect(q.lines).toEqual([]);
    expect(q.totalMinor).toBe(10000);
    expect(q.trial?.measuredUntil).toBe(NOW.toISOString()); // a running trial is measured up to now
  });

  it_('metered overage is the LOWER of the meter and the in-window figure, priced per catalog unit', async () => {
    const t = await seedClinic();
    const plan = await seedPlan({ max_ai_tokens: 10_000 });
    await price('AI_TOKENS', 1000, 500);
    // the meter says 25,000 (it also counts pre-window usage); the clinic's own rows say 12,000 inside the window
    await meter(t, '2026-11', { ai: 25_000 });
    await aiMessage(t, 7_000, at(3));
    await aiMessage(t, 5_000, at(6));
    await aiMessage(t, 9_000, at(-5)); // before the window: never billed
    const q = await usage.quote(t, plan, NOW);
    expect(q.lines).toHaveLength(1);
    expect(q.lines[0]).toMatchObject({
      itemKey: 'AI_TOKENS',
      used: 12_000,
      included: 10_000,
      overage: 2_000,
      units: 2,
      amountMinor: 1000,
    });
    expect(q.overageMinor).toBe(1000);
    expect(q.totalMinor).toBe(11000);
  });

  it_('never charges for usage the clinic own rows do not show (a meter alone is not enough)', async () => {
    const t = await seedClinic();
    const plan = await seedPlan({ max_ai_tokens: 1_000 });
    await price('AI_TOKENS', 1000, 500);
    await meter(t, '2026-11', { ai: 900_000 });
    const q = await usage.quote(t, plan, NOW);
    expect(q.lines).toEqual([]);
    expect(q.totalMinor).toBe(10000);
  });

  it_('never charges for capacity over the plan: the activation gate blocks it instead', async () => {
    const t = await seedClinic();
    const plan = await seedPlan({ max_customers: 10 });
    await price('customers', 1, 300, 'SAR', 'capacity');
    await customers(t, 15, at(4));
    const q = await usage.quote(t, plan, NOW);
    expect(q.lines).toEqual([]);
    expect(q.notCharged).toEqual([]);
    expect(q.totalMinor).toBe(10000);
  });


  it_('an unlimited plan column is never measured or charged', async () => {
    const t = await seedClinic();
    const plan = await seedPlan({ max_customers: null, max_ai_tokens: null });
    await price('customers', 1, 300, 'SAR', 'capacity');
    await customers(t, 50, at(3));
    expect((await usage.quote(t, plan, NOW)).lines).toEqual([]);
  });

  it_('lists an over-limit item with no catalog price as not charged', async () => {
    const t = await seedClinic();
    const plan = await seedPlan({ max_ai_tokens: 5_000 });
    await meter(t, '2026-11', { ai: 8_000 });
    await aiMessage(t, 8_000, at(3));
    const q = await usage.quote(t, plan, NOW);
    expect(q.lines).toEqual([]);
    expect(q.notCharged).toEqual([
      { itemKey: 'AI_TOKENS', overage: 3_000, reason: 'NO_PRICE' },
    ]);
    expect(q.totalMinor).toBe(10000);
  });

  it_('another clinic records never leak into the quote', async () => {
    const mine = await seedClinic();
    const other = await seedClinic();
    const plan = await seedPlan({ max_ai_tokens: 5_000 });
    await price('AI_TOKENS', 1000, 500);
    await meter(other, '2026-11', { ai: 99_999 });
    await aiMessage(other, 99_999, at(3));
    expect((await usage.quote(mine, plan, NOW)).lines).toEqual([]);
  });

  it_('is billed once: a clinic that already paid for anything pays the plan price alone', async () => {
    const t = await seedClinic();
    const plan = await seedPlan({ max_ai_tokens: 5_000 });
    await price('AI_TOKENS', 1000, 500);
    await meter(t, '2026-11', { ai: 20_000 });
    await aiMessage(t, 20_000, at(3));
    const sub = await insert('subscriptions', {
      tenantId: t,
      planId: plan.id,
      status: 'ACTIVE',
      starts_at: T0,
      ends_at: at(30),
      deleted_at: null,
    });
    await insert('subscription_invoices', {
      tenant_id: t,
      subscription_id: sub,
      amount: '100.00',
      status: 'PAID',
      currency: 'SAR',
      period_start: T0,
      period_end: at(30),
    });
    const q = await usage.quote(t, plan, NOW);
    expect(q.overageSkipped).toBe('ALREADY_PAID');
    expect(q.totalMinor).toBe(10000);
  });

  it_('a spent window is measured to its end, not to now', async () => {
    const t = await seedClinic({ startsAt: T0, endsAt: at(14) });
    const plan = await seedPlan({ max_ai_tokens: 5_000 });
    await price('AI_TOKENS', 1000, 500);
    await meter(t, '2026-11', { ai: 50_000 });
    await aiMessage(t, 8_000, at(5));
    await aiMessage(t, 9_000, at(20)); // after the window ended
    const q = await usage.quote(t, plan, at(40));
    expect(q.trial?.measuredUntil).toBe(at(14).toISOString());
    expect(q.lines[0]).toMatchObject({ used: 8_000, overage: 3_000 });
  });
});

/**
 * An invoice as issued BEFORE the activation gate: plan price plus 5 patients of
 * capacity. New quotes never produce this, but open ones still settle.
 */
function legacyQuote(plan: SubscriptionPlan): ActivationQuote {
  return {
    plan: { id: plan.id, name: plan.name, priceMinor: 10000 },
    currency: 'SAR',
    trial: null,
    overageSkipped: null,
    lines: [
      {
        itemKey: 'customers',
        kind: 'capacity',
        used: 15,
        included: 10,
        overage: 5,
        units: 5,
        unitSize: 1,
        unitPriceMinor: 300,
        amountMinor: 1500,
      },
    ],
    notCharged: [],
    overageMinor: 1500,
    totalMinor: 11500,
  };
}

describe('invoice lines — real database', () => {
  it_('are written with the invoice, add up to it, and are read back per tenant', async () => {
    const t = await seedClinic();
    const plan = await seedPlan({ max_customers: 10 });
    const q = legacyQuote(plan);
    const amount = (q.totalMinor / 100).toFixed(2);
    const sub = await insert('subscriptions', {
      tenantId: t,
      planId: plan.id,
      status: 'PENDING_PAYMENT',
      starts_at: NOW,
      ends_at: at(40),
      deleted_at: null,
    });
    const invId = await insert('subscription_invoices', {
      tenant_id: t,
      subscription_id: sub,
      amount,
      status: 'OPEN',
      currency: 'SAR',
      period_start: NOW,
      period_end: at(40),
      kind: 'INITIAL',
      target_plan_id: plan.id,
    });
    await insertInvoiceLines(ds, { id: invId, tenant_id: t, amount }, q);
    await insertInvoiceLines(ds, { id: invId, tenant_id: t, amount }, q); // a retry adds nothing

    const lines = (await listInvoiceLines(ds, t, [invId])).get(invId)!;
    expect(lines.map((l) => [l.kind, l.itemKey, l.amountMinor])).toEqual([
      ['PLAN', '', 10000],
      ['TRIAL_OVERAGE', 'customers', 1500],
    ]);
    expect(lines.reduce((s, l) => s + l.amountMinor, 0)).toBe(
      Math.round(Number(amount) * 100),
    );

    const stranger = await seedClinic();
    expect((await listInvoiceLines(ds, stranger, [invId])).size).toBe(0);
  });

  it_('refuse to be written when they disagree with the invoice amount', async () => {
    const t = await seedClinic();
    const plan = await seedPlan();
    const q = await usage.quote(t, plan, NOW);
    const sub = await insert('subscriptions', {
      tenantId: t,
      planId: plan.id,
      status: 'PENDING_PAYMENT',
      starts_at: NOW,
      ends_at: at(40),
      deleted_at: null,
    });
    const invId = await insert('subscription_invoices', {
      tenant_id: t,
      subscription_id: sub,
      amount: '99.00',
      status: 'OPEN',
      currency: 'SAR',
      period_start: NOW,
      period_end: at(40),
    });
    await expect(
      insertInvoiceLines(ds, { id: invId, tenant_id: t, amount: '99.00' }, q),
    ).rejects.toThrow(/lines total/);
  });
});

describe('paying the first invoice — real settlement', () => {
  const stub = new Proxy({}, { get: () => async () => undefined }) as never;

  function settlement() {
    return new InvoiceSettlementService(
      ds.getRepository(Tenant),
      ds.getRepository(SubscriptionPlan),
      ds,
      stub, // payment methods
      { invalidate: () => undefined } as never, // access cache
      { emit: () => true } as never, // events
      stub, // audit
      stub, // email
      undefined, // reconciliation queue
      tenantTrial,
      ledger,
      // The real fit check, on the real rows; only the storage quota is fixed.
      new PlanFitService(ds, { getTyped: async () => 100 } as never),
    );
  }

  async function pendingActivation() {
    const t = await seedClinic();
    const plan = await seedPlan({ max_customers: 10 });
    const q = legacyQuote(plan);
    const amount = (q.totalMinor / 100).toFixed(2);
    const sub = await insert('subscriptions', {
      tenantId: t,
      planId: plan.id,
      status: 'PENDING_PAYMENT',
      starts_at: new Date(),
      ends_at: at(400),
      deleted_at: null,
    });
    const invId = await insert('subscription_invoices', {
      tenant_id: t,
      subscription_id: sub,
      amount,
      status: 'OPEN',
      currency: 'SAR',
      period_start: new Date(),
      period_end: at(400),
      kind: 'INITIAL',
      target_plan_id: plan.id,
    });
    await insertInvoiceLines(ds, { id: invId, tenant_id: t, amount }, q);
    return { t, invId };
  }

  const evidence = () => ({
    source: 'charge' as const,
    provider: 'stub',
    reference: `chg_${randomUUID().slice(0, 8)}`,
  });

  it_('closes the running trial and grants exactly the capacity the overage paid for', async () => {
    const { t, invId } = await pendingActivation();
    // the window must be RUNNING at payment time for the close to be observable
    await ds.query(
      `UPDATE tenants SET trial_started_at = now() - interval '3 days', trial_ends_at = now() + interval '11 days' WHERE id = $1`,
      [t],
    );

    const res = await settlement().settleInvoicePaid(invId, evidence());
    expect(res.outcome).toBe('settled');

    const [row] = await ds.query(
      `SELECT trial_ends_at <= now() AS ended, trial_started_at IS NOT NULL AS started FROM tenants WHERE id = $1`,
      [t],
    );
    expect(row.ended).toBe(true);
    expect(row.started).toBe(true); // the start is history: never erased

    expect((await ledger.capacityMap(t)).get('customers')).toBe(5);
    const [{ n }] = await ds.query(
      `SELECT count(*)::int AS n FROM tenant_entitlement_ledger WHERE "tenantId" = $1 AND reason = 'trial_overage'`,
      [t],
    );
    expect(n).toBe(1);
  });

  it_('grants nothing twice when the same payment is replayed', async () => {
    const { t, invId } = await pendingActivation();
    const ev = evidence();
    await settlement().settleInvoicePaid(invId, ev);
    await settlement().settleInvoicePaid(invId, { ...ev, source: 'webhook' });
    // and the hook itself, called again for the same invoice, finds its grant
    const svc = settlement() as unknown as {
      applyTrialActivation(m: unknown, inv: unknown): Promise<void>;
    };
    await ds.transaction((m) =>
      svc.applyTrialActivation(m, { id: invId, tenant_id: t }),
    );
    expect((await ledger.capacityMap(t)).get('customers')).toBe(5);
  });

  it_('does not touch a trial that already ended', async () => {
    const { t, invId } = await pendingActivation();
    await ds.query(
      `UPDATE tenants SET trial_started_at = now() - interval '20 days', trial_ends_at = now() - interval '6 days' WHERE id = $1`,
      [t],
    );
    const [before] = await ds.query(
      `SELECT trial_ends_at FROM tenants WHERE id = $1`,
      [t],
    );
    await settlement().settleInvoicePaid(invId, evidence());
    const [after] = await ds.query(
      `SELECT trial_ends_at FROM tenants WHERE id = $1`,
      [t],
    );
    expect(new Date(after.trial_ends_at).getTime()).toBe(
      new Date(before.trial_ends_at).getTime(),
    );
  });
});
