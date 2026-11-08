import { AppError, ErrorCode } from '../../common/errors';
import type { BranchScope } from '../../core/branch-scope/branch-scope.service';
import { InvoicePaymentStatus, InvoiceStatus } from '../../entities/enums';
import { fromCents, toCents } from '../../common/utils/money.util';
import { balanceDueCents } from './invoice-collection';
import { CAPTURED_PAYMENT_STATUSES_SQL } from './payment-status-sql';
import { COUNTER_PAYMENT_GATEWAY } from './payments.constants';
import type { QueryInvoicesDto } from './dto/query-invoices.dto';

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
  snapshot: { clinicName?: string | null; clinicPhone?: string | null } | null;
}

const ROW_SELECT = `
  SELECT i."id", i."invoice_number", i."currency", i."total_amount", i."subtotal_amount",
         i."discount_amount", i."paid_amount", i."status", i."payment_status", i."source",
         i."issued_at", i."paid_at", i."created_at", i."snapshot",
         i."customerId" AS customer_id, c."full_name" AS customer_name,
         i."appointmentId" AS appointment_id,
         i."branchId" AS branch_id, b."name" AS branch_name,
         u."full_name" AS doctor_name,
         (SELECT string_agg(ii."description", ', ' ORDER BY ii."description")
            FROM "invoice_items" ii WHERE ii."invoiceId" = i."id") AS service_names,
         (SELECT array_agg(DISTINCT ${METHOD_KEY_SQL})
            ${INVOICE_PAYMENT_EXISTS}) AS methods`;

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
    balance_due: fromCents(
      balanceDueCents(r.payment_status, totalCents, paidCents),
    ),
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
  if (query.paymentStatus)
    w.push(`i."payment_status" = ${ph(query.paymentStatus)}`);
  if (query.source) w.push(`i."source" = ${ph(query.source)}`);
  if (query.customerId) w.push(`i."customerId" = ${ph(query.customerId)}`);
  if (query.appointmentId)
    w.push(`i."appointmentId" = ${ph(query.appointmentId)}`);
  if (query.staffId) w.push(`i."staffId" = ${ph(query.staffId)}`);
  if (query.branchId) w.push(`i."branchId" = ${ph(query.branchId)}`);
  if (query.from) w.push(`i."created_at" >= ${ph(new Date(query.from))}`);
  if (query.to) w.push(`i."created_at" < ${ph(new Date(query.to))}`);
  if (query.minTotal !== undefined)
    w.push(`i."total_amount" >= ${ph(query.minTotal)}`);
  if (query.maxTotal !== undefined)
    w.push(`i."total_amount" <= ${ph(query.maxTotal)}`);
  if (query.search) {
    const like = ph(`%${query.search.replace(/[\\%_]/g, (m) => `\\${m}`)}%`);
    w.push(`(i."invoice_number" ILIKE ${like} OR c."full_name" ILIKE ${like})`);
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

/** The Invoices tab: filtered, branch-scoped, newest first. */
export async function listInvoiceRows(
  db: Db,
  tenantId: string,
  query: QueryInvoicesDto,
  scope: BranchScope,
): Promise<{
  data: InvoiceListRow[];
  total: number;
  page: number;
  limit: number;
}> {
  const { where, params } = buildWhere(tenantId, query, scope);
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
            COALESCE(SUM(CASE WHEN i."payment_status" IN
                  ('${InvoicePaymentStatus.UNPAID}', '${InvoicePaymentStatus.PARTIALLY_PAID}')
                THEN i."total_amount" - i."paid_amount" ELSE 0 END), 0) AS outstanding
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
