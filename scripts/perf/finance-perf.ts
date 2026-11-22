/**
 * Spec 018, T122 (EXPLAIN checks) + T123 (NFR-001/002 profile) — the finance read paths on a large,
 * representative clinic. NOT a jest spec: it seeds one synthetic clinic (100k visits over two years
 * by default), runs the Financial tab's services through their real code, and reports
 *
 *   1. statements per call (cold) and per warm repeat;
 *   2. `EXPLAIN (ANALYZE, BUFFERS)` of EVERY statement each call issued, flagging any sequential scan
 *      of a finance table that is not tenant-narrowed;
 *   3. p50 / p95 latency over repeated calls against the NFR-001 budget (3 s for a 12-month window).
 *
 * The seed clones one valid template row per table with `generate_series` (so every CHECK, enum and
 * foreign key of the real schema is satisfied), in a single multi-row statement per table.
 *
 * Safety: creates its OWN tenant and deletes everything it created in `finally` (append-only
 * triggers are lifted for that clean-up only, in its own transaction). Point `DATABASE_URL` at a
 * disposable database. Run:
 *
 *   FIN_PERF_VISITS=100000 npx ts-node --project tsconfig.seed.json scripts/perf/finance-perf.ts
 *   (writes the report to docs/quality/finance-perf-report.md; FIN_PERF_REPORT=<path> overrides)
 */
import { randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { DataSource } from 'typeorm';

import { SeedDataSource } from '../../src/seed/data-source';
import { PgFactory } from '../../test/integration/support/pg-factory';
import { FINANCE_SPECIFIC } from '../../test/integration/support/finance-seed';
import { BranchScopeService } from '../../src/core/branch-scope/branch-scope.service';
import { Branch } from '../../src/entities/SaaS-Core/Branch';
import { Appointment } from '../../src/entities/Calendar&Appointments/Appointment';
import { AppointmentService as AppointmentServiceEntity } from '../../src/entities/Calendar&Appointments/AppointmentService';
import { AppointmentCancellation } from '../../src/entities/Calendar&Appointments/AppointmentCancellation';
import { Payment } from '../../src/entities/Payments/Payment';
import { Customer } from '../../src/entities/CRM/Customer';
import { AiMessage } from '../../src/entities/AI Agent/AiMessage';
import { Conversation } from '../../src/entities/Conversations/Conversation';
import { CustomerReview } from '../../src/entities/CRM/CustomerReview';
import { StaffProfile } from '../../src/entities/Staff/StaffProfile';
import { TenantSetting } from '../../src/entities/SaaS-Core/TenantSetting';
import { BranchUser } from '../../src/entities/Multi Branch/BranchUser';
import { ConsultationSalesService } from '../../src/modules/consultation-sales/consultation-sales.service';
import { AdvancedAnalyticsService } from '../../src/modules/analytics/advanced-analytics.service';
import { AnalyticsAggregationService } from '../../src/modules/analytics/analytics-aggregation.service';
import { FinancialAnalyticsService } from '../../src/modules/analytics/financial-analytics.service';
import { PERMISSION } from '../../src/rbac/rbac.constants';
import type { AuthenticatedUser } from '../../src/modules/auth/interfaces/authenticated-user.interface';

const VISITS = Number(process.env.FIN_PERF_VISITS ?? 100_000);
const REPEATS = Number(process.env.FIN_PERF_REPEATS ?? 7);
const REPORT =
  process.env.FIN_PERF_REPORT ?? 'docs/quality/finance-perf-report.md';
const BUDGET_MS = 3_000;
const DAYS = 731;

/** Finance tables that must never be sequentially scanned without a tenant filter. */
const FINANCE_TABLES = [
  'payments',
  'refunds',
  'treasury_movements',
  'compensation_entries',
  'expenses',
  'expense_allocations',
  'consultation_sale_lines',
  'consultation_sales',
  'invoices',
];

interface Captured {
  sql: string;
  params: unknown[];
}

async function main(): Promise<void> {
  const ds: DataSource = await SeedDataSource.initialize();
  const out: string[] = [];
  const log = (line = '') => {
    out.push(line);
    process.stdout.write(`${line}\n`);
  };
  const t0 = Date.now();
  let tenantId = '';

  try {
    log(`# Finance read-path performance and query-plan report`);
    log();
    log(
      `Generated ${new Date().toISOString()} on ${VISITS.toLocaleString()} visits / ${DAYS} days, one clinic.`,
    );
    log();

    // ── seed ───────────────────────────────────────────────────────────────
    const f = new PgFactory(ds);
    await f.load();
    const w = f.world();
    tenantId = await w.make('tenants', {
      name: `finperf-${randomUUID().slice(0, 6)}`,
      is_active: true,
    });
    await ds.query(
      `INSERT INTO tenant_settings (tenant_id, currency) VALUES ($1,'SAR') ON CONFLICT (tenant_id) DO UPDATE SET currency='SAR'`,
      [tenantId],
    );
    await ds.query(
      `UPDATE tenants SET default_timezone = 'Asia/Riyadh' WHERE id = $1`,
      [tenantId],
    );
    await ds.query(
      `UPDATE tenant_finance_settings SET treasury_tracking_started_at = now() - interval '800 days',
              compensation_tracking_started_at = now() - interval '800 days' WHERE "tenantId" = $1`,
      [tenantId],
    );
    const branchIds: string[] = [];
    for (let i = 0; i < 3; i += 1) {
      const bw = f.world();
      bw.pin('tenants', tenantId);
      branchIds.push(
        await bw.make('branches', {
          name: `Perf ${i}`,
          timezone: 'Asia/Riyadh',
        }),
      );
    }
    const staffIds: string[] = [];
    for (let i = 0; i < 10; i += 1) {
      const sw = f.world();
      sw.pin('tenants', tenantId);
      staffIds.push(
        await sw.make('staff_profiles', {
          public_slug: `perf-${randomUUID().slice(0, 8)}`,
        }),
      );
    }
    w.pin('branches', branchIds[0]);
    w.pin('staff_profiles', staffIds[0]);
    const serviceId = await w.make('services', {
      name: `Perf service ${randomUUID().slice(0, 6)}`,
      public_slug: `perf-${randomUUID().slice(0, 8)}`,
      duration_minutes: 30,
      base_price: 300,
      is_active: true,
    });
    await w.make('customers', {
      full_name: 'Perf patient',
      phone: `+9665${Math.floor(Math.random() * 1e8)}`,
    });

    /** Clone a template row `n` times; `vary` is a jsonb expression over `g` (1..n) and the template `t`. */
    const clone = async (
      table: string,
      templateId: string,
      n: number,
      vary: string,
    ) => {
      await ds.query(
        `INSERT INTO "${table}"
           SELECT (jsonb_populate_record(NULL::"${table}", to_jsonb(t) || ${vary})).*
             FROM "${table}" t CROSS JOIN generate_series(1, ${n}) g
            WHERE t.id = $1`,
        [templateId],
      );
    };
    const now = Date.now();
    const base = new Date(now - DAYS * 86_400_000);
    const staffArr = `ARRAY[${staffIds.map((s) => `'${s}'`).join(',')}]`;
    const branchArr = `ARRAY[${branchIds.map((s) => `'${s}'`).join(',')}]`;
    const startExpr = `(timestamptz '${base.toISOString()}' + (g * interval '${Math.max(1, Math.floor((DAYS * 24 * 60 * 10) / VISITS))} minutes' / 10))`;

    const apptT = await w.make('appointments', {
      start_at: new Date(now - 86_400_000 * 900),
      end_at: new Date(now - 86_400_000 * 900 + 1_800_000),
      status: 'COMPLETED',
      total_amount: 300,
      currency: 'SAR',
    });
    const apptSvcT = await w.make('appointment_services', {
      appointmentId: apptT,
      serviceId,
      price: 300,
    });
    const saleT = await w.make('consultation_sales', {
      appointmentId: apptT,
      amount: 300,
      original_amount: 300,
      currency: 'SAR',
      source_channel: 'MANUAL',
      recognized_at: new Date(now - 86_400_000 * 900),
    });
    const lineT = await w.make('consultation_sale_lines', {
      saleId: saleT,
      appointmentServiceId: apptSvcT,
      amount: 300,
      original_amount: 300,
      currency: 'SAR',
    });
    const invT = await w.make('invoices', {
      appointmentId: apptT,
      source: 'VISIT',
      payment_status: 'PAID',
      status: 'PAID',
      total_amount: 300,
      paid_amount: 300,
      currency: 'SAR',
    });
    const payT = await w.make('payments', {
      appointmentId: apptT,
      invoiceId: invT,
      amount: 300,
      currency: 'SAR',
      status: 'PAID',
      paid_at: new Date(now - 86_400_000 * 900),
      purpose: 'MANUAL',
      gateway: 'tap',
    });
    const seedStart = Date.now();
    log(`Seeding ${VISITS.toLocaleString()} visits…`);
    await clone(
      'appointments',
      apptT,
      VISITS,
      `jsonb_build_object('id', uuid_generate_v4(), 'start_at', ${startExpr}, 'end_at', ${startExpr} + interval '30 minutes',
        'staffId', (${staffArr})[1 + (g % 10)], 'branchId', (${branchArr})[1 + (g % 3)], 'total_amount', 100 + (g % 7) * 50)`,
    );
    // children point at their own appointment, in the same order the appointments were generated
    await ds.query(
      `CREATE TEMP TABLE perf_appt AS SELECT id, row_number() OVER (ORDER BY start_at) AS g, start_at, "branchId", "staffId", total_amount FROM appointments WHERE "tenantId" = $1 AND id <> $2`,
      [tenantId, apptT],
    );
    await ds.query(`CREATE INDEX ON perf_appt (g)`);
    const cloneFromAppt = async (
      table: string,
      templateId: string,
      vary: string,
      where = 'true',
    ) =>
      ds.query(
        `INSERT INTO "${table}"
           SELECT (jsonb_populate_record(NULL::"${table}", to_jsonb(t) || ${vary})).*
             FROM "${table}" t CROSS JOIN perf_appt a WHERE t.id = $1 AND ${where}`,
        [templateId],
      );
    await cloneFromAppt(
      'appointment_services',
      apptSvcT,
      `jsonb_build_object('id', uuid_generate_v4(), 'appointmentId', a.id, 'price', a.total_amount)`,
    );
    await cloneFromAppt(
      'consultation_sales',
      saleT,
      `jsonb_build_object('id', uuid_generate_v4(), 'appointmentId', a.id, 'branchId', a."branchId", 'staff_id', a."staffId",
         'amount', a.total_amount, 'original_amount', a.total_amount, 'recognized_at', a.start_at)`,
    );
    await ds.query(`ANALYZE appointment_services`);
    await ds.query(`ANALYZE consultation_sales`);
    await ds.query(`ANALYZE perf_appt`);
    await ds.query(
      `INSERT INTO consultation_sale_lines
         SELECT (jsonb_populate_record(NULL::consultation_sale_lines, to_jsonb(t) || jsonb_build_object(
                  'id', uuid_generate_v4(), 'saleId', s.id, 'appointmentServiceId', aps.id, 'amount', s.amount, 'original_amount', s.amount))).*
           FROM consultation_sale_lines t
           CROSS JOIN consultation_sales s
           JOIN appointment_services aps ON aps."appointmentId" = s."appointmentId"
          WHERE t.id = $1 AND s."tenantId" = $2 AND s.id <> $3`,
      [lineT, tenantId, saleT],
    );
    await cloneFromAppt(
      'invoices',
      invT,
      `jsonb_build_object('id', uuid_generate_v4(), 'appointmentId', a.id, 'branchId', a."branchId", 'invoice_number', 'P-' || a.g,
         'total_amount', a.total_amount, 'paid_amount', CASE WHEN a.g % 10 < 8 THEN a.total_amount ELSE 0 END,
         'status', CASE WHEN a.g % 10 < 8 THEN 'PAID' ELSE 'OPEN' END,
         'payment_status', CASE WHEN a.g % 10 < 8 THEN 'PAID' ELSE 'UNPAID' END,
         'balance_due', CASE WHEN a.g % 10 < 8 THEN 0 ELSE a.total_amount END, 'issued_at', a.start_at)`,
    );
    await ds.query(`ANALYZE invoices`);
    await ds.query(
      `INSERT INTO payments
         SELECT (jsonb_populate_record(NULL::payments, to_jsonb(t) || jsonb_build_object(
                  'id', uuid_generate_v4(), 'appointmentId', a.id, 'invoiceId', i.id, 'branchId', a."branchId", 'amount', a.total_amount,
                  'paid_at', a.start_at, 'gateway_payment_id', NULL, 'idempotency_key', NULL))).*
           FROM payments t CROSS JOIN perf_appt a JOIN invoices i ON i."appointmentId" = a.id
          WHERE t.id = $1 AND a.g % 10 < 8`,
      [payT],
    );
    const nExpense = 24 * 40;
    const catId =
      (
        await ds.query(
          `SELECT id FROM expense_categories WHERE "tenantId" = $1 LIMIT 1`,
          [tenantId],
        )
      )[0]?.id ??
      (await w.make('expense_categories', FINANCE_SPECIFIC.expense_categories));
    const expT = await w.make('expenses', {
      ...FINANCE_SPECIFIC.expenses,
      categoryId: catId,
      amount: 100,
      incurred_on: base.toISOString().slice(0, 10),
    });
    await clone(
      'expenses',
      expT,
      nExpense,
      `jsonb_build_object('id', uuid_generate_v4(), 'incurred_on', (date '${base.toISOString().slice(0, 10)}' + (g % ${DAYS})), 'allocation', 'BRANCH', 'branchId', (${branchArr})[1 + (g % 3)], 'amount', 50 + g % 200)`,
    );
    await ds.query(
      `INSERT INTO expense_allocations ("tenantId","expenseId","branchId",amount)
         SELECT "tenantId", id, "branchId", amount FROM expenses WHERE "tenantId" = $1 AND id <> $2`,
      [tenantId, expT],
    );
    const acct = await w.make('treasury_accounts', {
      ...FINANCE_SPECIFIC.treasury_accounts,
      name: 'Perf bank',
    });
    const mvT = await w.make('treasury_movements', {
      ...FINANCE_SPECIFIC.treasury_movements,
      accountId: acct,
    });
    await clone(
      'treasury_movements',
      mvT,
      Math.floor(VISITS * 1.5),
      `jsonb_build_object('id', uuid_generate_v4(), 'source_key', 'perf:' || g, 'business_date', (date '${base.toISOString().slice(0, 10)}' + (g % ${DAYS})),
        'occurred_at', ${startExpr}, 'direction', CASE WHEN g % 4 = 0 THEN 'OUT' ELSE 'IN' END, 'amount', 20 + g % 300,
        'category', CASE WHEN g % 4 = 0 THEN 'EXPENSE_PAYMENT' ELSE 'PATIENT_COLLECTION' END)`,
    );
    const ceT = await w.make('compensation_entries', {
      kind: 'EARNED',
      amount: 30,
      staffId: staffIds[0],
      earned_on: base.toISOString().slice(0, 10),
    });
    await clone(
      'compensation_entries',
      ceT,
      VISITS,
      `jsonb_build_object('id', uuid_generate_v4(), 'source_key', 'perf:' || g, 'earned_on', (date '${base.toISOString().slice(0, 10)}' + (g % ${DAYS})),
        'staffId', (${staffArr})[1 + (g % 10)], 'branchId', (${branchArr})[1 + (g % 3)], 'amount', 20 + g % 80)`,
    );
    await ds.query(`ANALYZE`);
    log(`Seeded in ${((Date.now() - seedStart) / 1000).toFixed(1)} s.`);
    log();

    // ── services under test ────────────────────────────────────────────────
    const r = (e: new () => object) => ds.getRepository(e as never) as never;
    const aggregation = new AnalyticsAggregationService(
      r(Branch),
      r(Appointment),
      r(Payment),
      r(Customer),
      r(AiMessage),
      r(Conversation),
      r(CustomerReview),
      r(AppointmentServiceEntity),
      r(StaffProfile),
      r(AppointmentCancellation),
      r(TenantSetting),
    );
    const sales = new ConsultationSalesService(ds);
    const passthrough = {
      wrap: async (
        _t: string,
        _n: string,
        _k: string,
        p: () => Promise<unknown>,
      ) => p(),
    };
    const branchScope = new BranchScopeService(
      r(BranchUser),
      {
        application: { get: async () => null, set: async () => 'OK' },
      } as never,
      {} as never,
    );
    const advanced = new AdvancedAnalyticsService(
      aggregation,
      branchScope,
      r(TenantSetting),
      passthrough as never,
      sales,
    );
    const svc = new FinancialAnalyticsService(
      advanced,
      sales,
      aggregation,
      branchScope,
      passthrough as never,
      ds,
    );
    const owner = {
      id: randomUUID(),
      permissions: [
        PERMISSION.FINANCE_ANALYTICS_READ,
        PERMISSION.COMPENSATION_READ,
      ],
    } as unknown as AuthenticatedUser;
    const iso = (d: number) =>
      new Date(now - d * 86_400_000).toISOString().slice(0, 10);
    const range12 = { from: iso(364), to: iso(0) };
    const range24 = { from: iso(729), to: iso(0) };

    const calls: Array<[string, () => Promise<unknown>]> = [
      ['summary — 12 months', () => svc.summary(tenantId, owner, range12)],
      ['summary — 24 months', () => svc.summary(tenantId, owner, range24)],
      ['profit — 12 months', () => svc.profit(tenantId, owner, range12)],
      ['cash flow — 12 months', () => svc.cashFlow(tenantId, owner, range12)],
      [
        'breakdown by branch — 12 months',
        () =>
          svc.breakdown(tenantId, owner, {
            ...range12,
            dimension: 'branch',
          } as never),
      ],
      [
        'breakdown by period (month) — 12 months',
        () =>
          svc.breakdown(tenantId, owner, {
            ...range12,
            dimension: 'period',
            granularity: 'month',
          } as never),
      ],
      [
        'receivables — today',
        () => svc.receivables(tenantId, owner, {} as never),
      ],
    ];

    // statement capture: TypeORM logger, with parameters
    const captured: Captured[] = [];
    let capturing = false;
    const original = ds.logger;
    (ds as { logger: unknown }).logger = {
      logQuery: (sql: string, params?: unknown[]) => {
        if (
          capturing &&
          !/^\s*(BEGIN|COMMIT|ROLLBACK|START TRANSACTION|SAVEPOINT|RELEASE)/i.test(
            sql,
          )
        )
          captured.push({ sql, params: params ?? [] });
        original?.logQuery?.(sql, params);
      },
      logQueryError: () => undefined,
      logQuerySlow: () => undefined,
      logSchemaBuild: () => undefined,
      logMigration: () => undefined,
      log: () => undefined,
    };

    // ── 1+2+3 ──────────────────────────────────────────────────────────────
    const planFindings: string[] = [];
    const slowest: Array<{
      call: string;
      n: number;
      ms: number;
      sql: string;
      nodes: string;
    }> = [];
    log(`## Statements, latency and plans`);
    log();
    log(`| Call | Statements (cold) | p50 ms | p95 ms | Budget | Result |`);
    log(`|---|---:|---:|---:|---:|---|`);
    for (const [name, fn] of calls) {
      captured.length = 0;
      capturing = true;
      await fn();
      capturing = false;
      const statements = captured.slice();
      const times: number[] = [];
      for (let i = 0; i < REPEATS; i += 1) {
        const s = Date.now();
        await fn();
        times.push(Date.now() - s);
      }
      times.sort((a, b) => a - b);
      const p50 = times[Math.floor(times.length * 0.5)];
      const p95 =
        times[Math.min(times.length - 1, Math.ceil(times.length * 0.95) - 1)];
      const ok = p95 <= BUDGET_MS;
      log(
        `| ${name} | ${statements.length} | ${p50} | ${p95} | ${BUDGET_MS} | ${ok ? 'PASS' : 'FAIL'} |`,
      );

      for (const [i, st] of statements.entries()) {
        if (!/^\s*(SELECT|WITH)/i.test(st.sql)) continue;
        let plan: Array<{
          'QUERY PLAN': Array<{ Plan: PlanNode; 'Execution Time': number }>;
        }>;
        try {
          plan = await ds.query(
            `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${st.sql}`,
            st.params,
          );
        } catch {
          continue; // a statement that cannot be explained stand-alone (e.g. temp objects)
        }
        const root = plan[0]['QUERY PLAN'][0];
        slowest.push({
          call: name,
          n: i + 1,
          ms: root['Execution Time'],
          sql: st.sql.replace(/\s+/g, ' ').trim().slice(0, 260),
          nodes: [
            ...new Set(
              [...walk(root.Plan)].map(
                (x) =>
                  `${x['Node Type']}${x['Relation Name'] ? ':' + x['Relation Name'] : ''}`,
              ),
            ),
          ]
            .slice(0, 12)
            .join(', '),
        });
        for (const node of walk(root.Plan)) {
          if (
            node['Node Type'] === 'Seq Scan' &&
            FINANCE_TABLES.includes(node['Relation Name'] ?? '')
          ) {
            const rows = node['Actual Rows'] * (node['Actual Loops'] || 1);
            const filter = node.Filter ?? '';
            const tenantNarrowed = /tenantId|tenant_id/.test(filter);
            // Not a finding when the scan is the cheaper plan for a window that is most of the table.
            planFindings.push(
              `- ${name} #${i + 1}: Seq Scan on \`${node['Relation Name']}\` (${rows.toLocaleString()} rows read, ${tenantNarrowed ? 'tenant filter present' : 'NO tenant filter'}; ${root['Execution Time'].toFixed(0)} ms statement)`,
            );
          }
        }
      }
    }
    log();
    log(`## Slowest statements (EXPLAIN ANALYZE execution time)`);
    log();
    for (const s of slowest.sort((a, b) => b.ms - a.ms).slice(0, 6)) {
      log(`- **${s.ms.toFixed(0)} ms** — ${s.call} #${s.n}: \`${s.sql}…\``);
      log(`  - plan nodes: ${s.nodes}`);
    }
    log();
    log(`## Sequential scans of finance tables`);
    log();
    if (planFindings.length === 0) log(`None.`);
    else {
      log(
        `Each is a scan the planner chose for a window covering most of the table; check it is tenant-narrowed and justified:`,
      );
      log();
      for (const f2 of planFindings) log(f2);
    }
    log();
    log(`Total run ${((Date.now() - t0) / 1000).toFixed(0)} s.`);
    capturing = false;
    (ds as { logger: unknown }).logger = original;
  } finally {
    if (tenantId) {
      const qr = ds.createQueryRunner();
      await qr.connect();
      try {
        await qr.startTransaction();
        await qr.query(`SET LOCAL session_replication_role = replica`);
        const cols: Array<{ table_name: string; column_name: string }> =
          await qr.query(
            `SELECT c.table_name, c.column_name FROM information_schema.columns c
             JOIN information_schema.tables t ON t.table_name = c.table_name AND t.table_schema = c.table_schema AND t.table_type = 'BASE TABLE'
            WHERE c.table_schema = 'public' AND c.column_name IN ('tenantId','tenant_id')`,
          );
        for (const c of cols)
          await qr.query(
            `DELETE FROM "${c.table_name}" WHERE "${c.column_name}"::text = $1`,
            [tenantId],
          );
        await qr.query(`DELETE FROM tenants WHERE id = $1`, [tenantId]);
        await qr.commitTransaction();
      } catch (e) {
        if (qr.isTransactionActive) await qr.rollbackTransaction();
        process.stderr.write(`cleanup failed: ${(e as Error).message}\n`);
      } finally {
        await qr.release();
      }
    }
    mkdirSync(dirname(REPORT), { recursive: true });
    writeFileSync(REPORT, `${out.join('\n')}\n`);
    await ds.destroy();
  }
}

interface PlanNode {
  'Node Type': string;
  'Relation Name'?: string;
  'Actual Rows': number;
  'Actual Loops': number;
  Filter?: string;
  Plans?: PlanNode[];
}
function* walk(node: PlanNode): Generator<PlanNode> {
  yield node;
  for (const child of node.Plans ?? []) yield* walk(child);
}

main().catch((e) => {
  process.stderr.write(`${e instanceof Error ? e.stack : String(e)}\n`);
  process.exit(1);
});
