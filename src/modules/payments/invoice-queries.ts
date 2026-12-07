import { AppError, ErrorCode } from '../../common/errors';
import type { BranchScope } from '../../core/branch-scope/branch-scope.service';
import {
  InvoicePaymentStatus,
  InvoiceSource,
  InvoiceStatus,
} from '../../entities/enums';
import { fromCents, toCents } from '../../common/utils/money.util';
import { CAPTURED_PAYMENT_STATUSES_SQL } from './payment-status-sql';
import { COUNTER_PAYMENT_GATEWAY } from './payments.constants';
import { cardTypeSql } from './card-types';
import {
  INVOICE_AGING_BUCKETS,
  type InvoiceAgingBucket,
  type QueryInvoicesDto,
} from './dto/query-invoices.dto';
import { PLATFORM_TIME_ZONE, parseInstantInZone } from '../scheduling/timezone.util';
import { ZATCA_STATUS_GROUP_SQL } from '../../entities/Zatca/ZatcaDocument';

/** Anything with a Postgres `query(sql, params)` — a DataSource, an EntityManager. */
interface Db {
  query(sql: string, params?: unknown[]): Promise<any>;
}

/** A payment's method key: the counter method, or the gateway for an online payment. */
const METHOD_KEY_SQL = `CASE WHEN p."gateway" = '${COUNTER_PAYMENT_GATEWAY}'
                              THEN COALESCE(p."payment_method", 'cash')
                              ELSE COALESCE(p."gateway", 'online') END`;

/** One captured payment of invoice `i`, aliased `p`. */
const INVOICE_PAYMENT_EXISTS = `FROM "payments" p
       WHERE p."invoiceId" = i."id" AND p."deleted_at" IS NULL
         AND p."status" IN (${CAPTURED_PAYMENT_STATUSES_SQL})`;

export interface InvoiceListRow {
  id: string;
  invoice_number: string;
  currency: string;
  total_amount: number;
  subtotal_amount: number;
  discount_amount: number;
  paid_amount: number;
  balance_due: number;
  status: InvoiceStatus;
  payment_status: InvoicePaymentStatus;
  source: string;
  issued_at: Date | null;
  paid_at: Date | null;
  created_at: Date;
  customer: { id: string; full_name: string } | null;
  appointment: { id: string } | null;
  branch: { id: string; name: string } | null;
  doctor: string | null;
  services: string | null;
  payment_methods: string[];
  /** How the invoice's e-invoice stands; null when none is owed. */
  zatca: {
    status: string;
    reason: string | null;
    /** `SIMPLIFIED_INVOICE` today; the kind (simplified / standard) is read from it. */
    type: string;
    environment: 'simulation' | 'production';
    reportedAt: string | null;
  } | null;
  clinic: { name: string | null; phone: string | null };
}

interface RawRow {
  id: string;
  invoice_number: string;
  currency: string;
  total_amount: string;
  subtotal_amount: string | null;
  discount_amount: string;
  paid_amount: string;
  balance_due: string;
  status: InvoiceStatus;
  payment_status: InvoicePaymentStatus;
  source: string;
  issued_at: Date | null;
  paid_at: Date | null;
  created_at: Date;
  customer_id: string | null;
  customer_name: string | null;
  appointment_id: string | null;
  branch_id: string | null;
  branch_name: string | null;
  doctor_name: string | null;
  service_names: string | null;
  methods: string[] | null;
  zatca: InvoiceListRow['zatca'];
  snapshot: { clinicName?: string | null; clinicPhone?: string | null } | null;
}

/** The newest e-invoice of invoice `i`'s sale (its credit notes are listed with the invoice). */
const ZATCA_OF_INVOICE = (column: string) =>
  `(SELECT ${column} FROM "zatca_documents" z
      WHERE z."tenantId" = i."tenantId" AND z."invoice_id" = i."id" AND z."source_type" = 'INVOICE'
      ORDER BY z."created_at" DESC LIMIT 1)`;

/** The e-invoice summary shown on each invoice row. */
const ZATCA_SUMMARY_SQL = ZATCA_OF_INVOICE(
  `json_build_object('status', z."status", 'reason', z."status_reason",
              'type', z."document_type", 'environment', z."environment",
              'reportedAt', z."reported_ts")`,
);

const ROW_SELECT = `
  SELECT i."id", i."invoice_number", i."currency", i."total_amount", i."subtotal_amount",
         i."discount_amount", i."paid_amount", i."balance_due", i."status", i."payment_status", i."source",
         i."issued_at", i."paid_at", i."created_at", i."snapshot",
         i."customerId" AS customer_id, c."full_name" AS customer_name,
         i."appointmentId" AS appointment_id,
         i."branchId" AS branch_id, b."name" AS branch_name,
         u."full_name" AS doctor_name,
         (SELECT string_agg(ii."description", ', ' ORDER BY ii."description")
            FROM "invoice_items" ii WHERE ii."invoiceId" = i."id") AS service_names,
         (SELECT array_agg(DISTINCT ${METHOD_KEY_SQL})
            ${INVOICE_PAYMENT_EXISTS}) AS methods,
         ${ZATCA_SUMMARY_SQL} AS zatca`;

const ROW_FROM = `
  FROM "invoices" i
  LEFT JOIN "customers" c ON c."id" = i."customerId"
  LEFT JOIN "branches" b ON b."id" = i."branchId"
  LEFT JOIN "staff_profiles" sp ON sp."id" = i."staffId"
  LEFT JOIN "users" u ON u."id" = sp."user_id"`;

function toRow(r: RawRow): InvoiceListRow {
  const totalCents = toCents(r.total_amount);
  const paidCents = toCents(r.paid_amount);
  return {
    id: r.id,
    invoice_number: r.invoice_number,
    currency: r.currency,
    total_amount: fromCents(totalCents),
    subtotal_amount: Number(r.subtotal_amount ?? r.total_amount),
    discount_amount: Number(r.discount_amount),
    paid_amount: fromCents(paidCents),
    // The one stored receivable (spec 018, R4): never re-derived from the status.
    balance_due: fromCents(toCents(r.balance_due)),
    status: r.status,
    payment_status: r.payment_status,
    source: r.source,
    issued_at: r.issued_at,
    paid_at: r.paid_at,
    created_at: r.created_at,
    customer: r.customer_id
      ? { id: r.customer_id, full_name: r.customer_name ?? '' }
      : null,
    appointment: r.appointment_id ? { id: r.appointment_id } : null,
    branch: r.branch_id ? { id: r.branch_id, name: r.branch_name ?? '' } : null,
    doctor: r.doctor_name,
    services: r.service_names,
    payment_methods: r.methods ?? [],
    zatca: r.zatca,
    clinic: {
      name: r.snapshot?.clinicName ?? null,
      phone: r.snapshot?.clinicPhone ?? null,
    },
  };
}

/** Builds the tenant + branch-scope + filter WHERE of the invoices list (params start at $1). */
function buildWhere(
  tenantId: string,
  query: Partial<QueryInvoicesDto>,
  scope: BranchScope,
  timezone: string = PLATFORM_TIME_ZONE,
): { where: string; params: unknown[] } {
  const params: unknown[] = [tenantId];
  const ph = (v: unknown): string => {
    params.push(v);
    return `$${params.length}`;
  };
  const w: string[] = [`i."tenantId" = $1`, `i."deleted_at" IS NULL`];

  // Branch scope: a branch-restricted caller sees only their branches' invoices.
  if (scope.branchIds !== null) {
    w.push(`i."branchId" = ANY(${ph(scope.branchIds)}::uuid[])`);
  }
  if (query.status) w.push(`i."status" = ${ph(query.status)}`);
  if (query.zatcaStatus) {
    w.push(`${ZATCA_OF_INVOICE('z."status"')} = ${ph(query.zatcaStatus)}`);
  }
  // Groups and kinds are fixed SQL keyed by a validated enum: nothing from the query is inlined.
  if (query.zatcaGroup) {
    w.push(
      `${ZATCA_OF_INVOICE(ZATCA_STATUS_GROUP_SQL[query.zatcaGroup])} IS TRUE`,
    );
  }
  if (query.zatcaType) {
    w.push(
      `${ZATCA_OF_INVOICE(
        query.zatcaType === 'SIMPLIFIED'
          ? `z."document_type" LIKE 'SIMPLIFIED%'`
          : `z."document_type" NOT LIKE 'SIMPLIFIED%'`,
      )} IS TRUE`,
    );
  }
  if (query.paymentStatus)
    w.push(`i."payment_status" = ${ph(query.paymentStatus)}`);
  if (query.source) w.push(`i."source" = ${ph(query.source)}`);
  if (query.customerId) w.push(`i."customerId" = ${ph(query.customerId)}`);
  if (query.appointmentId)
    w.push(`i."appointmentId" = ${ph(query.appointmentId)}`);
  if (query.hasBalance !== undefined) {
    w.push(query.hasBalance ? `i."balance_due" > 0` : `i."balance_due" = 0`);
  }
  if (query.agingBucket) {
    // Only an invoice that still owes money has an age; the bucket is counted
    // in clinic-local days (the same rule as the Financial tab's receivables).
    w.push(
      `i."balance_due" > 0 AND i."status" NOT IN ('${InvoiceStatus.VOID}', '${InvoiceStatus.DRAFT}')`,
      `i."payment_status" <> '${InvoicePaymentStatus.INSURANCE}'`,
      `${agingBucketSql(ph(timezone), 'now()')} = ${ph(query.agingBucket)}`,
    );
  }
  if (query.staffId) w.push(`i."staffId" = ${ph(query.staffId)}`);
  if (query.branchId) w.push(`i."branchId" = ${ph(query.branchId)}`);
  // A bound with `Z` / an offset is an exact instant; a date-only or zone-less
  // bound is read on the CLINIC's calendar (so 2026-11-10 starts at Riyadh
  // midnight, not at UTC midnight three hours earlier).
  if (query.from)
    w.push(`i."created_at" >= ${ph(parseInstantInZone(query.from, timezone))}`);
  if (query.to)
    w.push(`i."created_at" < ${ph(parseInstantInZone(query.to, timezone))}`);
  if (query.minTotal !== undefined)
    w.push(`i."total_amount" >= ${ph(query.minTotal)}`);
  if (query.maxTotal !== undefined)
    w.push(`i."total_amount" <= ${ph(query.maxTotal)}`);
  if (query.search) {
    const like = ph(`%${query.search.replace(/[\\%_]/g, (m) => `\\${m}`)}%`);
    w.push(`(i."invoice_number" ILIKE ${like} OR c."full_name" ILIKE ${like})`);
  }
  if (query.cardType) {
    w.push(
      `EXISTS (SELECT 1 ${INVOICE_PAYMENT_EXISTS} AND ${cardTypeSql('p')} = ${ph(query.cardType)})`,
    );
  }
  if (query.method === 'insurance') {
    w.push(`i."payment_status" = '${InvoicePaymentStatus.INSURANCE}'`);
  } else if (query.method === 'none') {
    w.push(
      `i."payment_status" <> '${InvoicePaymentStatus.INSURANCE}' AND NOT EXISTS (SELECT 1 ${INVOICE_PAYMENT_EXISTS})`,
    );
  } else if (query.method) {
    w.push(
      `EXISTS (SELECT 1 ${INVOICE_PAYMENT_EXISTS} AND ${METHOD_KEY_SQL} = ${ph(query.method)})`,
    );
  }
  return { where: w.join(' AND '), params };
}

/**
 * Age bucket of an invoice (aliased `i`) at `ref`, in CLINIC-LOCAL calendar days
 * from its issue date. `tz` / `ref` are SQL fragments (a bound parameter and
 * `now()` or a bound instant) — never user text.
 */
export function agingBucketSql(tz: string, ref: string): string {
  const age = `((${ref} AT TIME ZONE ${tz}::text)::date - (COALESCE(i."issued_at", i."created_at") AT TIME ZONE ${tz}::text)::date)`;
  return `(CASE WHEN ${age} <= 30 THEN '0-30' WHEN ${age} <= 60 THEN '31-60' WHEN ${age} <= 90 THEN '61-90' ELSE '90+' END)`;
}

/** The Invoices tab: filtered, branch-scoped, newest first. */
export async function listInvoiceRows(
  db: Db,
  tenantId: string,
  query: QueryInvoicesDto,
  scope: BranchScope,
  timezone: string = PLATFORM_TIME_ZONE,
): Promise<{
  data: InvoiceListRow[];
  total: number;
  page: number;
  limit: number;
}> {
  const { where, params } = buildWhere(tenantId, query, scope, timezone);
  const [{ count }]: Array<{ count: string }> = await db.query(
    `SELECT COUNT(*) AS count ${ROW_FROM} WHERE ${where}`,
    params,
  );
  const rows: RawRow[] = await db.query(
    `${ROW_SELECT} ${ROW_FROM} WHERE ${where}
      ORDER BY COALESCE(i."issued_at", i."created_at") DESC, i."id" DESC
      LIMIT ${Number(query.limit)} OFFSET ${(Number(query.page) - 1) * Number(query.limit)}`,
    params,
  );
  return {
    data: rows.map(toRow),
    total: Number(count),
    page: query.page,
    limit: query.limit,
  };
}

export interface CustomerFinancialTotals {
  currency: string;
  invoices: number;
  invoiced: number;
  paid: number;
  outstanding: number;
}

export interface CustomerFinancialPayment {
  id: string;
  invoiceId: string;
  invoiceNumber: string;
  amount: number;
  refundedAmount: number;
  currency: string;
  method: string;
  status: string;
  paidAt: Date | null;
  collectedBy: string | null;
}

export interface CustomerFinancials {
  customerId: string;
  /** One row per currency — amounts in different currencies are never added together. */
  totals: CustomerFinancialTotals[];
  invoices: InvoiceListRow[];
  payments: CustomerFinancialPayment[];
}

/**
 * A patient's money at this clinic: what was invoiced, what was paid, what is
 * still owed — per currency — with the invoice and payment history. Tenant and
 * branch scoped; a foreign customer id is a 404.
 */
export async function loadCustomerFinancials(
  db: Db,
  tenantId: string,
  customerId: string,
  scope: BranchScope,
): Promise<CustomerFinancials> {
  const known: unknown[] = await db.query(
    `SELECT 1 FROM "customers" WHERE "id" = $1 AND "tenantId" = $2`,
    [customerId, tenantId],
  );
  if (known.length === 0) {
    throw new AppError(ErrorCode.NOT_FOUND, { message: 'Customer not found' });
  }

  const base = buildWhere(tenantId, { customerId }, scope);
  // Drafts and void invoices are not money owed.
  const live = `${base.where} AND i."status" NOT IN ('${InvoiceStatus.VOID}', '${InvoiceStatus.DRAFT}')`;

  const totals: Array<{
    currency: string;
    invoices: string;
    invoiced: string;
    paid: string;
    outstanding: string;
  }> = await db.query(
    `SELECT i."currency", COUNT(*) AS invoices,
            COALESCE(SUM(i."total_amount"), 0) AS invoiced,
            COALESCE(SUM(i."paid_amount"), 0) AS paid,
            COALESCE(SUM(i."balance_due"), 0) AS outstanding
       ${ROW_FROM} WHERE ${live}
      GROUP BY i."currency" ORDER BY i."currency"`,
    base.params,
  );

  const invoiceRows: RawRow[] = await db.query(
    `${ROW_SELECT} ${ROW_FROM} WHERE ${live}
      ORDER BY COALESCE(i."issued_at", i."created_at") DESC, i."id" DESC LIMIT 200`,
    base.params,
  );

  const payments: Array<{
    id: string;
    invoice_id: string;
    invoice_number: string;
    amount: string;
    refunded_amount: string;
    currency: string;
    method: string;
    status: string;
    paid_at: Date | null;
    collected_by_name: string | null;
  }> = await db.query(
    `SELECT p."id", i."id" AS invoice_id, i."invoice_number", p."amount",
            p."refunded_amount", p."currency", ${METHOD_KEY_SQL} AS method,
            p."status", p."paid_at", cu."full_name" AS collected_by_name
       ${ROW_FROM}
       JOIN "payments" p ON p."invoiceId" = i."id" AND p."deleted_at" IS NULL
                        AND p."status" IN (${CAPTURED_PAYMENT_STATUSES_SQL})
       LEFT JOIN "users" cu ON cu."id" = p."collected_by_user_id"
      WHERE ${live}
      ORDER BY p."paid_at" DESC NULLS LAST, p."id" DESC LIMIT 200`,
    base.params,
  );

  return {
    customerId,
    totals: totals.map((t) => ({
      currency: t.currency,
      invoices: Number(t.invoices),
      invoiced: fromCents(toCents(t.invoiced)),
      paid: fromCents(toCents(t.paid)),
      outstanding: fromCents(toCents(t.outstanding)),
    })),
    invoices: invoiceRows.map(toRow),
    payments: payments.map((p) => ({
      id: p.id,
      invoiceId: p.invoice_id,
      invoiceNumber: p.invoice_number,
      amount: Number(p.amount),
      refundedAmount: Number(p.refunded_amount),
      currency: p.currency,
      method: p.method,
      status: p.status,
      paidAt: p.paid_at,
      collectedBy: p.collected_by_name,
    })),
  };
}

// ───────────────────────── Receivables (spec 018, US5) ──────────────────────── //

export interface ReceivablesBucketRow {
  bucket: InvoiceAgingBucket;
  amount: number;
  count: number;
}

export interface Receivables {
  currency: string;
  /** The instant the figures are as of; `null` = now (the stored balances). */
  asOf: string | null;
  /** Σ balance due of issued, non-void, non-insurance invoices. */
  total: number;
  count: number;
  /** Always the four buckets, in age order; Σ buckets = `total` exactly. */
  buckets: ReceivablesBucketRow[];
  /** Insurance-covered invoices: settled outside the counter, never receivables. */
  insuranceCovered: { amount: number; count: number };
  /** Completed visits that have no live invoice yet (their value, not a balance). */
  uninvoicedCompleted: { amount: number; count: number };
  /** Receivables in another currency: disclosed, never converted or added. */
  otherCurrency: { count: number; amount: number };
}

export interface ReceivablesArgs {
  tenantId: string;
  /** The clinic's reporting currency: the only one the figures add up. */
  currency: string;
  /** Clinic-local timezone that defines a calendar day (the one reporting rule). */
  timezone: string;
  /** NULL = every branch incl. branchless (a clinic-wide caller). */
  branchIds: string[] | null;
  /** The as-of instant (end of the as-of day). Omit for "now": the stored balances are read directly. */
  asOf?: Date | null;
}

const CAPTURED_PAYMENT = `p."status" IN (${CAPTURED_PAYMENT_STATUSES_SQL}) AND p."deleted_at" IS NULL`;

/**
 * Receivables as of a date, aged by issue date in clinic-local days — THE
 * receivables authority: the Invoices tab and the Financial tab (and, later, the
 * month-close snapshot and the export) all call it (LXXVI).
 *
 * "Now" is the stored `invoices.balance_due` (a plain SUM). A past date D is
 * recomputed from the dated events — issued ≤ D, payments paid ≤ D, refunds
 * completed ≤ D, void after D — with the same rule `syncInvoiceBalance` applies,
 * and a parity test pins the two together. Three statements: one grouped
 * aggregate, one for insurance cover, one for uninvoiced visits.
 */
export async function receivablesAsOf(
  db: Db,
  args: ReceivablesArgs,
): Promise<Receivables> {
  const { tenantId, currency, branchIds } = args;
  const asOf = args.asOf ?? null;
  const base = await receivableBuckets(db, args);

  // Insurance cover: the invoice total, never a balance.
  const insParams: unknown[] = [tenantId, currency];
  const insPh = (v: unknown): string => {
    insParams.push(v);
    return `$${insParams.length}`;
  };
  const insBranch = branchIds
    ? ` AND i."branchId" = ANY(${insPh(branchIds)}::uuid[])`
    : '';
  const insAsOf = asOf
    ? ` AND COALESCE(i."issued_at", i."created_at") <= ${insPh(asOf)}`
    : '';
  const [insured]: Array<{ amount: string; n: string }> = await db.query(
    `SELECT COALESCE(SUM(i."total_amount"), 0) AS amount, COUNT(*) AS n
       FROM "invoices" i
      WHERE i."tenantId" = $1 AND i."deleted_at" IS NULL AND i."currency" = $2
        AND i."status" NOT IN ('${InvoiceStatus.VOID}', '${InvoiceStatus.DRAFT}')
        AND i."payment_status" = '${InvoicePaymentStatus.INSURANCE}'${insBranch}${insAsOf}`,
    insParams,
  );

  const uninvoiced = await uninvoicedTotals(db, {
    tenantId,
    currency,
    branchIds,
    asOf,
  });

  return {
    ...base,
    insuranceCovered: {
      amount: fromCents(toCents(insured?.amount ?? 0)),
      count: Number(insured?.n ?? 0),
    },
    uninvoicedCompleted: uninvoiced,
  };
}

/**
 * The aging aggregate of {@link receivablesAsOf} — ONE grouped statement. The
 * Financial summary's receivables tile calls this directly (it needs only the
 * total), so the tile and the Invoices/receivables views can never differ.
 */
export async function receivableBuckets(
  db: Db,
  args: ReceivablesArgs,
): Promise<
  Pick<
    Receivables,
    'currency' | 'asOf' | 'total' | 'count' | 'buckets' | 'otherCurrency'
  >
> {
  const { tenantId, currency, timezone, branchIds } = args;
  const asOf = args.asOf ?? null;
  const params: unknown[] = [tenantId, timezone];
  const ph = (v: unknown): string => {
    params.push(v);
    return `$${params.length}`;
  };
  const branch = branchIds
    ? ` AND i."branchId" = ANY(${ph(branchIds)}::uuid[])`
    : '';

  let rows: Array<{
    currency: string;
    bucket: InvoiceAgingBucket;
    amount: string;
    n: string;
  }>;
  if (asOf === null) {
    rows = await db.query(
      `SELECT i."currency", ${agingBucketSql('$2', 'now()')} AS bucket,
              COALESCE(SUM(i."balance_due"), 0) AS amount, COUNT(*) AS n
         FROM "invoices" i
        WHERE i."tenantId" = $1 AND i."deleted_at" IS NULL
          AND i."status" NOT IN ('${InvoiceStatus.VOID}', '${InvoiceStatus.DRAFT}')
          AND i."payment_status" <> '${InvoicePaymentStatus.INSURANCE}'
          AND i."balance_due" > 0${branch}
        GROUP BY 1, 2`,
      params,
    );
  } else {
    const at = ph(asOf);
    rows = await db.query(
      `SELECT x."currency", x.bucket, SUM(x.due) AS amount, COUNT(*) AS n
         FROM (
           SELECT i."currency", ${agingBucketSql('$2', at)} AS bucket,
                  GREATEST(i."total_amount" - COALESCE(cr.credited, 0)
                           - (COALESCE(pd.paid, 0) - COALESCE(cr.returned, 0)), 0) AS due
             FROM "invoices" i
             LEFT JOIN LATERAL (
               SELECT SUM(p."amount") AS paid FROM "payments" p
                WHERE p."invoiceId" = i."id" AND ${CAPTURED_PAYMENT}
                  AND p."paid_at" <= ${at}
             ) pd ON true
             LEFT JOIN LATERAL (
               SELECT SUM(r."amount") FILTER (WHERE r."invoice_effect" = 'RETURN') AS returned,
                      SUM(r."amount") FILTER (WHERE r."invoice_effect" IS DISTINCT FROM 'RETURN') AS credited
                 FROM "refunds" r
                 JOIN "payments" p ON p."id" = r."paymentId"
                WHERE p."invoiceId" = i."id" AND r."status" = 'SUCCEEDED'
                  AND COALESCE(r."completed_at", r."created_at") <= ${at}
             ) cr ON true
            WHERE i."tenantId" = $1 AND i."deleted_at" IS NULL
              AND i."status" <> '${InvoiceStatus.DRAFT}'
              AND i."payment_status" <> '${InvoicePaymentStatus.INSURANCE}'
              AND COALESCE(i."issued_at", i."created_at") <= ${at}
              AND (i."status" <> '${InvoiceStatus.VOID}'
                   OR (i."voided_at" IS NOT NULL AND i."voided_at" > ${at}))${branch}
         ) x
        WHERE x.due > 0
        GROUP BY 1, 2`,
      params,
    );
  }

  const byBucket = new Map<InvoiceAgingBucket, { cents: number; n: number }>(
    INVOICE_AGING_BUCKETS.map((b) => [b, { cents: 0, n: 0 }]),
  );
  const other = { cents: 0, n: 0 };
  for (const r of rows) {
    if (r.currency === currency) {
      const b = byBucket.get(r.bucket);
      if (b) {
        b.cents += toCents(r.amount);
        b.n += Number(r.n);
      }
    } else {
      other.cents += toCents(r.amount);
      other.n += Number(r.n);
    }
  }
  const buckets = INVOICE_AGING_BUCKETS.map((bucket) => ({
    bucket,
    amount: fromCents(byBucket.get(bucket)!.cents),
    count: byBucket.get(bucket)!.n,
  }));

  return {
    currency,
    asOf: asOf ? asOf.toISOString() : null,
    total: fromCents(buckets.reduce((acc, b) => acc + toCents(b.amount), 0)),
    count: buckets.reduce((acc, b) => acc + b.count, 0),
    buckets,
    otherCurrency: { count: other.n, amount: fromCents(other.cents) },
  };
}

// ─────────────────────────── Completed, not invoiced ────────────────────────── //

/**
 * "Completed visits with no live invoice": a visit with a price that nobody has
 * invoiced yet (insured visits excluded — they are settled outside the counter).
 * The invoice of a visit is the live non-MANUAL, non-void one — the same
 * predicate `findLiveInvoiceId` and the partial unique index use.
 */
function uninvoicedWhere(
  alias: string,
  ph: (v: unknown) => string,
  args: {
    tenantId: string;
    branchIds: string[] | null;
    asOf?: Date | null;
  },
): string {
  const a = alias;
  const w = [
    `${a}."tenantId" = ${ph(args.tenantId)}`,
    `${a}."deleted_at" IS NULL`,
    `${a}."status" = 'COMPLETED'`,
    `COALESCE(${a}."total_amount", 0) > 0`,
    `${a}."payment_status" <> 'INSURANCE'`,
  ];
  if (args.branchIds) {
    w.push(`${a}."branchId" = ANY(${ph(args.branchIds)}::uuid[])`);
  }
  if (args.asOf) {
    const at = ph(args.asOf);
    w.push(`${a}."completed_at" <= ${at}`);
    w.push(
      `NOT EXISTS (SELECT 1 FROM "invoices" iv
                    WHERE iv."tenantId" = ${a}."tenantId" AND iv."appointmentId" = ${a}."id"
                      AND iv."source" <> '${InvoiceSource.MANUAL}' AND iv."deleted_at" IS NULL
                      AND COALESCE(iv."issued_at", iv."created_at") <= ${at}
                      AND (iv."status" <> '${InvoiceStatus.VOID}'
                           OR (iv."voided_at" IS NOT NULL AND iv."voided_at" > ${at})))`,
    );
  } else {
    w.push(
      `NOT EXISTS (SELECT 1 FROM "invoices" iv
                    WHERE iv."tenantId" = ${a}."tenantId" AND iv."appointmentId" = ${a}."id"
                      AND iv."source" <> '${InvoiceSource.MANUAL}'
                      AND iv."status" <> '${InvoiceStatus.VOID}' AND iv."deleted_at" IS NULL)`,
    );
  }
  return w.join(' AND ');
}

async function uninvoicedTotals(
  db: Db,
  args: {
    tenantId: string;
    currency: string;
    branchIds: string[] | null;
    asOf?: Date | null;
  },
): Promise<{ amount: number; count: number }> {
  const params: unknown[] = [];
  const ph = (v: unknown): string => {
    params.push(v);
    return `$${params.length}`;
  };
  const where = uninvoicedWhere('a', ph, args);
  const [row]: Array<{ amount: string; n: string }> = await db.query(
    `SELECT COALESCE(SUM(a."total_amount"), 0) AS amount, COUNT(*) AS n
       FROM "appointments" a
      WHERE ${where} AND a."currency" = ${ph(args.currency)}`,
    params,
  );
  return {
    amount: fromCents(toCents(row?.amount ?? 0)),
    count: Number(row?.n ?? 0),
  };
}

export interface UninvoicedVisitRow {
  appointmentId: string;
  completedAt: Date | null;
  totalAmount: number;
  currency: string;
  paymentStatus: string;
  customer: { id: string; fullName: string } | null;
  doctor: string | null;
  branch: { id: string; name: string } | null;
}

/** The "Completed, not invoiced" view: branch-scoped, newest completion first, paged. */
export async function listUninvoicedVisits(
  db: Db,
  tenantId: string,
  scope: BranchScope,
  page: { page: number; limit: number },
): Promise<{
  data: UninvoicedVisitRow[];
  total: number;
  page: number;
  limit: number;
}> {
  const params: unknown[] = [];
  const ph = (v: unknown): string => {
    params.push(v);
    return `$${params.length}`;
  };
  const where = uninvoicedWhere('a', ph, {
    tenantId,
    branchIds: scope.branchIds,
  });
  const from = `FROM "appointments" a
       LEFT JOIN "customers" c ON c."id" = a."customerId"
       LEFT JOIN "branches" b ON b."id" = a."branchId"
       LEFT JOIN "staff_profiles" sp ON sp."id" = a."staffId"
       LEFT JOIN "users" u ON u."id" = sp."user_id"`;
  const [{ count }]: Array<{ count: string }> = await db.query(
    `SELECT COUNT(*) AS count FROM "appointments" a WHERE ${where}`,
    params,
  );
  const rows: Array<{
    id: string;
    completed_at: Date | null;
    total_amount: string;
    currency: string;
    payment_status: string;
    customer_id: string | null;
    customer_name: string | null;
    doctor_name: string | null;
    branch_id: string | null;
    branch_name: string | null;
  }> = await db.query(
    `SELECT a."id", a."completed_at", a."total_amount", a."currency", a."payment_status",
            c."id" AS customer_id, c."full_name" AS customer_name,
            u."full_name" AS doctor_name, b."id" AS branch_id, b."name" AS branch_name
       ${from}
      WHERE ${where}
      ORDER BY a."completed_at" DESC NULLS LAST, a."id" DESC
      LIMIT ${Number(page.limit)} OFFSET ${(Number(page.page) - 1) * Number(page.limit)}`,
    params,
  );
  return {
    data: rows.map((r) => ({
      appointmentId: r.id,
      completedAt: r.completed_at,
      totalAmount: fromCents(toCents(r.total_amount)),
      currency: r.currency,
      paymentStatus: r.payment_status,
      customer: r.customer_id
        ? { id: r.customer_id, fullName: r.customer_name ?? '' }
        : null,
      doctor: r.doctor_name,
      branch: r.branch_id ? { id: r.branch_id, name: r.branch_name ?? '' } : null,
    })),
    total: Number(count),
    page: page.page,
    limit: page.limit,
  };
}
