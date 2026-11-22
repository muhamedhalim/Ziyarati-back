/**
 * Independent oracle for the finance oracle seed (spec 018, task T002).
 *
 * The figures here are computed two ways, and neither calls the services under
 * test:
 *  1. EXPECTED — constants derived BY HAND from the seed's scenario map
 *     (`finance-oracle.seed.ts`), i.e. quickstart S1/S2 written out.
 *  2. `oracle*` — hand-written SQL over the raw tables, used to cross-check the
 *     constants and to give later tests a way to recompute a figure for any window.
 *
 * Windows are half-open `[from, to)` clinic-local days, in Asia/Riyadh (the
 * reporting timezone of the oracle clinic), in the reporting currency SAR.
 */
import type { DataSource } from 'typeorm';

import { ORACLE } from './finance-oracle.seed';

export const REPORTING_TZ = 'Asia/Riyadh';
export const REPORTING_CURRENCY = 'SAR';

export interface WindowExpectation {
  from: string;
  to: string;
  grossSales: number;
  discounts: number;
  netSales: number;
  grossCollections: number;
  refunds: number;
  collectedRevenue: number;
}

/** Hand-derived from the scenario map (seed header). */
export const EXPECTED = {
  /** Quickstart S1: V1+V2+V3; 200 collected, 50 refunded. */
  november: {
    from: '2026-11-01',
    to: '2026-12-01',
    grossSales: 900,
    discounts: 50,
    netSales: 850,
    grossCollections: 200,
    refunds: 50,
    collectedRevenue: 150,
  } satisfies WindowExpectation,
  /**
   * V4 (300) + the Cairo visit (100, already 1 Dec in the clinic timezone);
   * 300 collected; refunds 30 (V4) + 20 (V1's payment, quickstart S1.4).
   */
  december: {
    from: '2026-12-01',
    to: '2027-01-01',
    grossSales: 400,
    discounts: 0,
    netSales: 400,
    grossCollections: 300,
    refunds: 50,
    collectedRevenue: 250,
  } satisfies WindowExpectation,
  /** The insurance visit only. */
  october: {
    from: '2026-10-01',
    to: '2026-11-01',
    grossSales: 300,
    discounts: 0,
    netSales: 300,
    grossCollections: 0,
    refunds: 0,
    collectedRevenue: 0,
  } satisfies WindowExpectation,
  /** The USD payment is excluded from reporting-currency sums and disclosed. */
  otherCurrencyNovember: { count: 1, amount: 80 },
  /** As of 2026-11-20: V1 150 (17 days old), V2 300 (45 days old); V4 not yet issued. */
  receivablesAsOfNov20: {
    total: 450,
    byInvoice: { v1: 150, v2: 300 },
    insuranceCovered: { count: 1, amount: 300 },
    uninvoicedCompleted: { count: 1, amount: 250 }, // V3
  },
  /** As of 2026-12-31: V4 was fully paid, so its 30 refund is a credit and leaves 0 owed. */
  receivablesAsOfDec31: {
    total: 450,
    byInvoice: { v1: 150, v2: 300, v4: 0 },
    uninvoicedCompleted: { count: 2, amount: 350 }, // V3 + the Cairo visit
  },
  /** Clinic B's own figures — clinic A's numbers must never include them. */
  clinicB: { grossSalesNovember: 100, grossCollectionsNovember: 100 },
} as const;

const CAPTURED = `('PAID','PARTIALLY_REFUNDED','REFUNDED')`;
const CLINIC_PURPOSES = `('BOOKING','MANUAL')`;

async function hasRefundCompletedAt(ds: DataSource): Promise<boolean> {
  const rows = await ds.query(
    `SELECT 1 FROM information_schema.columns WHERE table_name='refunds' AND column_name='completed_at'`,
  );
  return rows.length > 0;
}

const num = (v: unknown): number => Number(v ?? 0);

async function window(
  ds: DataSource,
  tenantId: string,
  from: string,
  to: string,
  branchIds: string[] | null,
) {
  const completedExpr = (await hasRefundCompletedAt(ds))
    ? `COALESCE(r.completed_at, r.created_at)`
    : `r.created_at`;
  const branchSales = branchIds ? `AND s."branchId" = ANY($5::uuid[])` : '';
  const branchPay = branchIds
    ? `AND COALESCE(p."branchId", a."branchId") = ANY($5::uuid[])`
    : '';
  const params = (extra: unknown[]) => [
    tenantId,
    from,
    to,
    REPORTING_TZ,
    ...extra,
  ];
  const bp = branchIds ? [branchIds] : [];

  const [sales] = await ds.query(
    `SELECT COALESCE(SUM(s.original_amount),0) AS gross, COALESCE(SUM(s.amount),0) AS net
       FROM consultation_sales s
      WHERE s."tenantId" = $1 AND s.currency = '${REPORTING_CURRENCY}'
        AND (s.recognized_at AT TIME ZONE $4)::date >= $2::date
        AND (s.recognized_at AT TIME ZONE $4)::date <  $3::date ${branchSales}`,
    params(bp),
  );
  const [coll] = await ds.query(
    `SELECT COALESCE(SUM(p.amount),0) AS gross
       FROM payments p LEFT JOIN appointments a ON a.id = p."appointmentId"
      WHERE p."tenantId" = $1 AND p.currency = '${REPORTING_CURRENCY}' AND p.deleted_at IS NULL
        AND p.status IN ${CAPTURED} AND p.purpose IN ${CLINIC_PURPOSES}
        AND (COALESCE(p.paid_at, p.created_at) AT TIME ZONE $4)::date >= $2::date
        AND (COALESCE(p.paid_at, p.created_at) AT TIME ZONE $4)::date <  $3::date ${branchPay}`,
    params(bp),
  );
  const [ref] = await ds.query(
    `SELECT COALESCE(SUM(r.amount),0) AS refunds
       FROM refunds r JOIN payments p ON p.id = r."paymentId"
       LEFT JOIN appointments a ON a.id = p."appointmentId"
      WHERE r."tenantId" = $1 AND r.status = 'SUCCEEDED' AND p.currency = '${REPORTING_CURRENCY}'
        AND p.deleted_at IS NULL AND p.purpose IN ${CLINIC_PURPOSES}
        AND (${completedExpr} AT TIME ZONE $4)::date >= $2::date
        AND (${completedExpr} AT TIME ZONE $4)::date <  $3::date ${branchPay}`,
    params(bp),
  );
  return { sales, coll, ref };
}

/** Gross / discounts / net sales for a window, from the raw sales rows. */
export async function oracleSales(
  ds: DataSource,
  tenantId: string,
  from: string,
  to: string,
  branchIds: string[] | null = null,
) {
  const { sales } = await window(ds, tenantId, from, to, branchIds);
  const grossSales = num(sales.gross);
  const netSales = num(sales.net);
  return { grossSales, discounts: grossSales - netSales, netSales };
}

/** Gross collections, refunds and collected revenue for a window (Q1: refunds by refund date). */
export async function oracleCollections(
  ds: DataSource,
  tenantId: string,
  from: string,
  to: string,
  branchIds: string[] | null = null,
) {
  const { coll, ref } = await window(ds, tenantId, from, to, branchIds);
  const grossCollections = num(coll.gross);
  const refunds = num(ref.refunds);
  return {
    grossCollections,
    refunds,
    collectedRevenue: grossCollections - refunds,
  };
}

/** Payments left out of the reporting currency, disclosed rather than converted. */
export async function oracleOtherCurrency(
  ds: DataSource,
  tenantId: string,
  from: string,
  to: string,
) {
  const [row] = await ds.query(
    `SELECT count(*)::int AS count, COALESCE(SUM(p.amount),0) AS amount
       FROM payments p
      WHERE p."tenantId" = $1 AND p.currency <> '${REPORTING_CURRENCY}' AND p.deleted_at IS NULL
        AND p.status IN ${CAPTURED} AND p.purpose IN ${CLINIC_PURPOSES}
        AND (COALESCE(p.paid_at, p.created_at) AT TIME ZONE '${REPORTING_TZ}')::date >= $2::date
        AND (COALESCE(p.paid_at, p.created_at) AT TIME ZONE '${REPORTING_TZ}')::date <  $3::date`,
    [tenantId, from, to],
  );
  return { count: num(row.count), amount: num(row.amount) };
}

/**
 * Outstanding receivables per invoice as of a clinic-local date (spec metric
 * "Outstanding Receivables"): balance = max(total − credits − (paid − returned), 0), from
 * dated events. A refund is a CREDIT when the invoice was already fully paid when it
 * completed (OD-2); otherwise it RETURNS money and the amount stays owed (Q2).
 */
export async function oracleReceivables(
  ds: DataSource,
  tenantId: string,
  asOf: string,
): Promise<{ total: number; byInvoice: Record<string, number> }> {
  const completedExpr = (await hasRefundCompletedAt(ds))
    ? `COALESCE(r.completed_at, r.created_at)`
    : `r.created_at`;
  const rows: Array<{ id: string; balance: string }> = await ds.query(
    `WITH inv AS (
       SELECT i.id, i.total_amount::numeric AS total
         FROM invoices i
         LEFT JOIN appointments a ON a.id = i."appointmentId"
        WHERE i."tenantId" = $1 AND i.deleted_at IS NULL
          AND i.status NOT IN ('VOID','DRAFT')
          AND COALESCE(a.payment_status::text, '') <> 'INSURANCE'
          AND (i.issued_at AT TIME ZONE '${REPORTING_TZ}')::date <= $2::date
     ),
     pay AS (
       SELECT p."invoiceId" AS invoice_id, p.amount::numeric AS amount,
              COALESCE(p.paid_at, p.created_at) AS at
         FROM payments p
        WHERE p."tenantId" = $1 AND p.deleted_at IS NULL AND p.status IN ${CAPTURED}
          AND p."invoiceId" IS NOT NULL
          AND (COALESCE(p.paid_at, p.created_at) AT TIME ZONE '${REPORTING_TZ}')::date <= $2::date
     ),
     ref AS (
       SELECT p."invoiceId" AS invoice_id, r.amount::numeric AS amount, ${completedExpr} AS at
         FROM refunds r JOIN payments p ON p.id = r."paymentId"
        WHERE r."tenantId" = $1 AND r.status = 'SUCCEEDED' AND p."invoiceId" IS NOT NULL
          AND (${completedExpr} AT TIME ZONE '${REPORTING_TZ}')::date <= $2::date
     ),
     classified AS (
       SELECT ref.invoice_id, ref.amount,
              (SELECT COALESCE(SUM(pay.amount),0) FROM pay
                WHERE pay.invoice_id = ref.invoice_id AND pay.at <= ref.at)
              >= (SELECT total FROM inv WHERE inv.id = ref.invoice_id) AS is_credit
         FROM ref
     )
     SELECT inv.id,
            GREATEST(
              inv.total
              - COALESCE((SELECT SUM(amount) FROM classified WHERE invoice_id = inv.id AND is_credit), 0)
              - (COALESCE((SELECT SUM(amount) FROM pay WHERE invoice_id = inv.id), 0)
                 - COALESCE((SELECT SUM(amount) FROM classified WHERE invoice_id = inv.id AND NOT is_credit), 0)),
              0) AS balance
       FROM inv`,
    [tenantId, asOf],
  );
  const byInvoice: Record<string, number> = {};
  let total = 0;
  for (const r of rows) {
    byInvoice[r.id] = num(r.balance);
    total += num(r.balance);
  }
  return { total, byInvoice };
}

/** Receivable balance of one of the oracle's named invoices, by key. */
export const invoiceKey = {
  v1: ORACLE.invoice.v1,
  v2: ORACLE.invoice.v2,
  v4: ORACLE.invoice.v4,
};
