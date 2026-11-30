import { fromCents, toCents } from '../../common/utils/money.util';
import { PLATFORM_TIME_ZONE } from '../scheduling/timezone.util';

/**
 * Gross Sales, Discounts and Net Sales — the ONE implementation (spec 018,
 * research R6, task T029; docs/FINANCIAL-RULES.md).
 *
 * A SALE EVENT is one of
 *   · a VISIT: one `consultation_sales` row (a completed visit), dated by its
 *     recognition (completion). gross = `COALESCE(original_amount, amount)` — the
 *     pre-promotion value — and net = `amount`;
 *   · an INVOICE: an ISSUED manual (non-visit) invoice (`source = MANUAL`, no
 *     appointment, not DRAFT), dated by `issued_at`. net = `total_amount`;
 *     gross = `subtotal_amount`, else `total_amount + discount_amount`;
 *   · an INVOICE_VOID: voiding such an invoice posts the NEGATIVE of its sale on
 *     the void date (`voided_at`), never rewriting the issue date — so a closed
 *     month never changes (OD-3).
 *
 *   Gross Sales = Σ gross · Net Sales = Σ net · Discounts = Gross − Net.
 *
 * A visit invoice's discount is NEVER added again: it is already the promotion
 * discount inside the visit's sale (T1). Refunds do not reduce these figures — a
 * refund is its own figure (`payments/collected-revenue.sql`).
 *
 * Parameter convention: $1 tenant · $2 currency · $3 window start · $4 window end
 * (both inclusive instants, as `dayRangeInZone` produces) · $5 branch ids (NULL =
 * every branch incl. unattributed; an array = only those, EMPTY matches nothing →
 * a scope with no branches fails closed) · $6 IANA timezone (period grouping).
 */

export type SalesDimension =
  | 'branch'
  | 'doctor'
  | 'service'
  | 'channel'
  | 'period';
export type SalesGranularity = 'day' | 'week' | 'month';

export interface SalesDb {
  query(sql: string, params?: unknown[]): Promise<any>;
}

export interface SalesScope {
  tenantId: string;
  currency: string;
  window: { start: Date; end: Date };
  /** NULL = every branch incl. unattributed; an array = only those (empty = nothing). */
  branchIds: readonly string[] | null;
}

export interface SalesFigures {
  grossSales: number;
  discounts: number;
  netSales: number;
  /** Net of the non-visit (manual invoice) sales, voids included — already part of `netSales`. */
  nonVisitSales: number;
  visits: number;
  invoices: number;
}

export interface SalesFigureRow {
  /** NULL = the "unattributed" bucket (no branch / doctor / service / channel). */
  key: string | null;
  label: string | null;
  grossSales: number;
  discounts: number;
  netSales: number;
  /** Distinct sales (visits + invoices) behind the row. */
  count: number;
}

const INVOICE_BASE = `i."tenantId" = $1 AND i."currency" = $2
       AND i."appointmentId" IS NULL AND i."source" = 'MANUAL'
       AND i."deleted_at" IS NULL AND i."status" <> 'DRAFT' AND i."issued_at" IS NOT NULL`;
const INVOICE_GROSS = `COALESCE(i."subtotal_amount", i."total_amount" + COALESCE(i."discount_amount", 0))`;

/**
 * The sale events as a subquery (`FROM (…) e`). Columns: `ref`, `kind`, `at`,
 * `gross`, `net`, `branch_id`, `staff_id`, `channel`, `service_id`.
 * `byLine: true` expands each visit over its stored service lines (a visit with
 * no stored line counts once, with a NULL service), which is what the service
 * dimension needs; the line shares add up to the sale exactly.
 */
export function salesEventsSql(options: { byLine?: boolean } = {}): string {
  const visit = options.byLine
    ? `SELECT cs."id" AS ref, 'VISIT'::text AS kind, cs."recognized_at" AS at,
              COALESCE(l."original_amount", cs."original_amount", cs."amount") AS gross,
              COALESCE(l."amount", cs."amount") AS net,
              cs."branchId" AS branch_id, cs."staff_id" AS staff_id,
              cs."source_channel" AS channel, l."serviceId" AS service_id
         FROM "consultation_sales" cs
         LEFT JOIN "consultation_sale_lines" l ON l."saleId" = cs."id" AND l."tenantId" = cs."tenantId"
        WHERE cs."tenantId" = $1 AND cs."currency" = $2
          AND cs."recognized_at" BETWEEN $3 AND $4`
    : `SELECT cs."id" AS ref, 'VISIT'::text AS kind, cs."recognized_at" AS at,
              COALESCE(cs."original_amount", cs."amount") AS gross, cs."amount" AS net,
              cs."branchId" AS branch_id, cs."staff_id" AS staff_id,
              cs."source_channel" AS channel, NULL::uuid AS service_id
         FROM "consultation_sales" cs
        WHERE cs."tenantId" = $1 AND cs."currency" = $2
          AND cs."recognized_at" BETWEEN $3 AND $4`;
  return `(
    ${visit}
    UNION ALL
    SELECT i."id", 'INVOICE'::text, i."issued_at",
           ${INVOICE_GROSS}, i."total_amount",
           i."branchId", NULL::uuid, NULL::varchar, NULL::uuid
      FROM "invoices" i
     WHERE ${INVOICE_BASE} AND i."issued_at" BETWEEN $3 AND $4
    UNION ALL
    SELECT i."id", 'INVOICE_VOID'::text, i."voided_at",
           -(${INVOICE_GROSS}), -i."total_amount",
           i."branchId", NULL::uuid, NULL::varchar, NULL::uuid
      FROM "invoices" i
     WHERE ${INVOICE_BASE} AND i."voided_at" IS NOT NULL AND i."voided_at" BETWEEN $3 AND $4
  ) e`;
}

const BRANCH_FILTER = `($5::uuid[] IS NULL OR e.branch_id = ANY($5::uuid[]))`;

const cents = (v: unknown): number => toCents(v == null ? 0 : (v as string));

function params(scope: SalesScope, tz: string | null = null): unknown[] {
  return [
    scope.tenantId,
    scope.currency,
    scope.window.start,
    scope.window.end,
    scope.branchIds == null ? null : [...scope.branchIds],
    tz,
  ];
}

/** Gross / discounts / net sales (and the non-visit part) in ONE statement. */
export async function querySalesFigures(
  db: SalesDb,
  scope: SalesScope,
): Promise<SalesFigures> {
  const [row]: Array<Record<string, string | null>> = await db.query(
    `SELECT COALESCE(SUM(e.gross), 0) AS gross,
            COALESCE(SUM(e.net), 0) AS net,
            COALESCE(SUM(e.net) FILTER (WHERE e.kind <> 'VISIT'), 0) AS non_visit,
            COUNT(*) FILTER (WHERE e.kind = 'VISIT') AS visits,
            COUNT(*) FILTER (WHERE e.kind = 'INVOICE') AS invoices
       FROM ${salesEventsSql()}
      WHERE ${BRANCH_FILTER}`,
    // $6 is unused here; passing it keeps one parameter convention for every statement.
    params(scope).slice(0, 5),
  );
  const gross = cents(row.gross);
  const net = cents(row.net);
  return {
    grossSales: fromCents(gross),
    discounts: fromCents(gross - net),
    netSales: fromCents(net),
    nonVisitSales: fromCents(cents(row.non_visit)),
    visits: Number(row.visits),
    invoices: Number(row.invoices),
  };
}

/**
 * Sales by one dimension, in ONE statement. A row with a NULL key is the
 * "unattributed" bucket (a manual invoice with no branch, a sale with no doctor,
 * a visit with no stored service line…). Σ rows = the totals of
 * {@link querySalesFigures} exactly (both read the same events).
 */
export async function querySalesBreakdown(
  db: SalesDb,
  scope: SalesScope,
  dimension: SalesDimension,
  options: { granularity?: SalesGranularity; timezone?: string } = {},
): Promise<SalesFigureRow[]> {
  const byLine = dimension === 'service';
  const granularity = options.granularity ?? 'day';
  const tz = options.timezone ?? PLATFORM_TIME_ZONE;

  const keyed: Record<SalesDimension, { select: string; join: string; group: string }> =
    {
      branch: {
        select: `e.branch_id::text AS key, MAX(b."name") AS label`,
        join: `LEFT JOIN "branches" b ON b."id" = e.branch_id`,
        group: `e.branch_id`,
      },
      doctor: {
        select: `e.staff_id::text AS key, MAX(COALESCE(NULLIF(sp."title", ''), u."full_name")) AS label`,
        join: `LEFT JOIN "staff_profiles" sp ON sp."id" = e.staff_id
               LEFT JOIN "users" u ON u."id" = sp."user_id"`,
        group: `e.staff_id`,
      },
      service: {
        select: `e.service_id::text AS key, MAX(sv."name") AS label`,
        join: `LEFT JOIN "services" sv ON sv."id" = e.service_id`,
        group: `e.service_id`,
      },
      channel: {
        select: `e.channel AS key, e.channel AS label`,
        join: ``,
        group: `e.channel`,
      },
      period: {
        select: `to_char(date_trunc('${granularity}', e.at AT TIME ZONE $6), 'YYYY-MM-DD') AS key,
                 to_char(date_trunc('${granularity}', e.at AT TIME ZONE $6), 'YYYY-MM-DD') AS label`,
        join: ``,
        group: `to_char(date_trunc('${granularity}', e.at AT TIME ZONE $6), 'YYYY-MM-DD')`,
      },
    };
  const k = keyed[dimension];

  const rows: Array<{
    key: string | null;
    label: string | null;
    gross: string;
    net: string;
    count: string;
  }> = await db.query(
    `SELECT ${k.select},
            COALESCE(SUM(e.gross), 0) AS gross,
            COALESCE(SUM(e.net), 0) AS net,
            COUNT(DISTINCT e.ref) AS count
       FROM ${salesEventsSql({ byLine })}
       ${k.join}
      WHERE ${BRANCH_FILTER}
      GROUP BY ${k.group}
      ORDER BY 1 NULLS LAST`,
    dimension === 'period' ? params(scope, tz) : params(scope).slice(0, 5),
  );
  return rows.map((r) => {
    const gross = cents(r.gross);
    const net = cents(r.net);
    return {
      key: r.key,
      label: r.label,
      grossSales: fromCents(gross),
      discounts: fromCents(gross - net),
      netSales: fromCents(net),
      count: Number(r.count),
    };
  });
}

/**
 * Sales LEFT OUT of every figure because they are in another currency (visits and
 * issued manual invoices): disclosed, never converted (FR-A021). Branch-scoped
 * by the same rule as the figures, so a restricted caller never learns another
 * branch's volume. ONE statement.
 */
export async function queryOtherCurrencySales(
  db: SalesDb,
  scope: SalesScope,
): Promise<{ count: number; amount: number }> {
  const [row]: Array<{ count: string; amount: string }> = await db.query(
    `SELECT COUNT(*) AS count, COALESCE(SUM(x.net), 0) AS amount
       FROM (
         SELECT cs."amount" AS net, cs."branchId" AS branch_id
           FROM "consultation_sales" cs
          WHERE cs."tenantId" = $1 AND cs."currency" <> $2
            AND cs."recognized_at" BETWEEN $3 AND $4
         UNION ALL
         SELECT i."total_amount", i."branchId"
           FROM "invoices" i
          WHERE i."tenantId" = $1 AND i."currency" <> $2
            AND i."appointmentId" IS NULL AND i."source" = 'MANUAL'
            AND i."deleted_at" IS NULL AND i."status" <> 'DRAFT' AND i."issued_at" IS NOT NULL
            AND i."issued_at" BETWEEN $3 AND $4
       ) x
      WHERE ($5::uuid[] IS NULL OR x.branch_id = ANY($5::uuid[]))`,
    params(scope).slice(0, 5),
  );
  return { count: Number(row.count), amount: fromCents(cents(row.amount)) };
}
