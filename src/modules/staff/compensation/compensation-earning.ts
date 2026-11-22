import type { EntityManager } from 'typeorm';

import { fromCents, toCents } from '../../../common/utils/money.util';
import { todayInZone } from '../../analytics/analytics.constants';
import { queryReportingTimezone } from '../../analytics/reporting-timezone.sql';
import {
  classifyRefund,
  REFUND_CLASS,
} from '../../payments/collected-revenue.sql';
import { isUuid } from '../../payments/payments.constants';
import { scheduleFinanceCacheBust } from '../../finance-periods/finance-cache-bust';
import {
  isTrackedAt,
  readFinanceSettings,
} from '../../finance-periods/finance-settings';
import { assertFinancialDateOpen } from '../../finance-periods/period-lock';
import {
  computeEarnedLines,
  cumulativeRefundDeductions,
  termValueUnits,
  type AgreementTerm,
  type TermKind,
  type TermScope,
} from './compensation-calc';

/**
 * The write-path hooks that put a doctor's earnings into the compensation ledger
 * (spec 018, internal-hooks §1, T095/T096). Plain functions over the caller's
 * `EntityManager`: each runs in the SAME transaction as the event it mirrors and
 * is idempotent by its source key, so a visit is never completed without its
 * earned entries and a replay adds nothing. Never calls an external service.
 *
 *  - {@link recordCompensationForCompletedVisit} — called by
 *    `AppointmentService.changeStatus(→ COMPLETED)` right after the sale (the
 *    appointment row is already locked). Source key `visit-line:{aps}`.
 *  - {@link recordCompensationRefundDeduction} — called by the refund completion
 *    paths for a SUCCEEDED refund. Source key `refund:{refund}:line:{aps}`.
 *
 * Tracking start (Q4, R11): nothing is written for a visit completed before
 * `compensation_tracking_started_at`, and a refund deduction needs the visit's
 * EARNED entries. A doctor with no agreement in force earns no entries at all
 * (the migration script's `--catch-up` records them once an agreement exists);
 * a doctor WITH an agreement but no rule for a line gets a 0 entry flagged
 * `unmatched` (FR-020a).
 */

/** Clinic-local `YYYY-MM-DD` of an instant. */
const localDate = (tz: string, at: Date): string => todayInZone(tz, at);

export interface RecordedEarnings {
  /** Entries this call inserted (0 on a replay or when nothing is owed). */
  written: number;
  /** Why nothing was written, when `written` is 0. */
  skipped?:
    | 'NO_VISIT'
    | 'NO_DOCTOR'
    | 'NOT_TRACKED'
    | 'NO_LINES'
    | 'NO_AGREEMENT'
    | 'REPLAY';
}

type VisitRow = {
  staffId: string | null;
  branchId: string | null;
  currency: string;
  total: string;
  completed_at: Date | null;
  has_settings: boolean;
  tracking: Date | null;
  lines: Array<{ id: string; serviceId: string | null; price: string }>;
};

type AgreementRow = {
  id: string;
  currency: string;
  effective_from: string | Date;
  periodic_amount: string | null;
  monthly_minimum: string | null;
  terms: Array<{
    scope: TermScope;
    serviceId: string | null;
    kind: TermKind;
    value: number | string;
  }>;
};

const ymd = (v: string | Date): string => {
  if (typeof v === 'string') return v.slice(0, 10);
  return `${v.getFullYear()}-${String(v.getMonth() + 1).padStart(2, '0')}-${String(v.getDate()).padStart(2, '0')}`;
};

/** The agreement version in force on a clinic-local date, with its terms, in ONE statement. */
export async function readAgreementInForce(
  m: EntityManager,
  tenantId: string,
  staffId: string,
  onDate: string,
): Promise<{
  id: string;
  currency: string;
  effectiveFrom: string;
  periodicCents: number | null;
  minimumCents: number | null;
  terms: AgreementTerm[];
} | null> {
  const [row] = (await m.query(
    `SELECT ca."id", ca."currency", ca."effective_from", ca."periodic_amount", ca."monthly_minimum",
            (SELECT COALESCE(jsonb_agg(jsonb_build_object(
                      'scope', t."scope", 'serviceId', t."serviceId",
                      'kind', t."kind", 'value', t."value")), '[]'::jsonb)
               FROM "compensation_agreement_terms" t
              WHERE t."agreementId" = ca."id") AS terms
       FROM "compensation_agreements" ca
      WHERE ca."tenantId" = $1 AND ca."staffId" = $2 AND ca."effective_from" <= $3::date
      ORDER BY ca."effective_from" DESC
      LIMIT 1`,
    [tenantId, staffId, onDate],
  )) as AgreementRow[];
  if (!row) return null;
  return {
    id: row.id,
    currency: row.currency.trim(),
    effectiveFrom: ymd(row.effective_from),
    periodicCents:
      row.periodic_amount === null ? null : toCents(row.periodic_amount),
    minimumCents:
      row.monthly_minimum === null ? null : toCents(row.monthly_minimum),
    terms: row.terms.map((t) => ({
      scope: t.scope,
      serviceId: t.serviceId,
      kind: t.kind,
      valueUnits: termValueUnits(t.kind, t.value),
    })),
  };
}

/**
 * Records what the visit's doctor earned, one entry per service line (FR-022).
 * The basis is each line's share of the visit's sale value (`allocateVisitLines`,
 * the same rule that fills the sale lines), regardless of payment (FR-022d).
 */
export async function recordCompensationForCompletedVisit(
  m: EntityManager,
  tenantId: string,
  appointmentId: string,
  actorUserId: string | null | undefined,
): Promise<RecordedEarnings> {
  const [visit] = (await m.query(
    `SELECT a."staffId", a."branchId", a."currency", COALESCE(a."total_amount", 0) AS total,
            a."completed_at",
            (s."tenantId" IS NOT NULL) AS has_settings,
            s."compensation_tracking_started_at" AS tracking,
            (SELECT COALESCE(jsonb_agg(jsonb_build_object(
                      'id', aps."id", 'serviceId', aps."serviceId", 'price', aps."price")
                    ORDER BY aps."created_at", aps."id"), '[]'::jsonb)
               FROM "appointment_services" aps WHERE aps."appointmentId" = a."id") AS lines
       FROM "appointments" a
       LEFT JOIN "tenant_finance_settings" s ON s."tenantId" = a."tenantId"
      WHERE a."id" = $1 AND a."tenantId" = $2 AND a."status" = 'COMPLETED'`,
    [appointmentId, tenantId],
  )) as VisitRow[];
  if (!visit) return { written: 0, skipped: 'NO_VISIT' };
  if (!visit.staffId) return { written: 0, skipped: 'NO_DOCTOR' };
  if (visit.lines.length === 0) return { written: 0, skipped: 'NO_LINES' };

  // A tenant created after the foundation migration has no settings row yet: the
  // reader creates it (tracking from creation once the capability is released).
  const tracking = visit.has_settings
    ? visit.tracking
    : (await readFinanceSettings(m, tenantId)).compensationTrackingStartedAt;
  const completedAt = visit.completed_at ?? new Date();
  if (!isTrackedAt(tracking, completedAt)) {
    return { written: 0, skipped: 'NOT_TRACKED' };
  }

  const tz = await queryReportingTimezone(m, tenantId);
  const completedOn = localDate(tz, completedAt);
  const agreement = await readAgreementInForce(
    m,
    tenantId,
    visit.staffId,
    completedOn,
  );
  if (!agreement) return { written: 0, skipped: 'NO_AGREEMENT' };

  const earned = computeEarnedLines({
    totalCents: toCents(visit.total),
    lines: visit.lines.map((l) => ({
      id: l.id,
      serviceId: l.serviceId,
      priceCents: toCents(l.price),
    })),
    terms: agreement.terms,
    valueInAgreementCurrency:
      visit.currency.trim().toUpperCase() === agreement.currency,
  });

  const when = await assertFinancialDateOpen(m, tenantId, completedOn, 'shift');
  const createdBy = isUuid(actorUserId) ? actorUserId : null;

  const params: unknown[] = [
    tenantId,
    visit.staffId,
    visit.branchId,
    agreement.currency,
    when.date,
    when.originalDate,
    appointmentId,
    agreement.id,
    createdBy,
  ];
  const values = earned.map((line) => {
    const snapshot = {
      agreementVersion: agreement.effectiveFrom,
      termScope: line.termScope,
      termKind: line.termKind,
      rate: line.rate,
      basis: 'LINE_NET_AFTER_DISCOUNT',
      eligibleAmount: fromCents(line.eligibleCents),
      computedAmount: fromCents(line.computedCents),
      currency: agreement.currency,
      ...(line.unmatched
        ? { unmatched: true, unmatchedReason: line.unmatchedReason }
        : {}),
    };
    params.push(
      line.appointmentServiceId,
      fromCents(line.computedCents),
      JSON.stringify(snapshot),
      `visit-line:${line.appointmentServiceId}`,
    );
    const n = params.length;
    return `($1, $2, $3, 'EARNED', $${n - 2}, $4, $5, $6, $7, $${n - 3}, $8, $${n - 1}::jsonb, $${n}, $9)`;
  });
  const inserted = (await m.query(
    `INSERT INTO "compensation_entries"
       ("tenantId", "staffId", "branchId", "kind", "amount", "currency", "earned_on",
        "original_earned_on", "appointmentId", "appointmentServiceId", "agreementId",
        "snapshot", "source_key", "created_by_user_id")
     VALUES ${values.join(', ')}
     ON CONFLICT ("tenantId", "source_key") DO NOTHING
     RETURNING "id"`,
    params,
  )) as unknown[];
  const rows = Array.isArray(inserted[0])
    ? (inserted[0] as unknown[])
    : inserted;
  if (rows.length > 0) scheduleFinanceCacheBust(m, tenantId);
  return rows.length > 0
    ? { written: rows.length }
    : { written: 0, skipped: 'REPLAY' };
}

// ───────────────────────────── refund deductions ──────────────────────────── //

export interface RefundForCompensation {
  id: string;
  /** Integer cents, > 0. */
  amountCents: number;
  /** When the refund completed. */
  completedAt: Date;
  invoiceEffect: 'CREDIT' | 'RETURN' | null | undefined;
}

export interface RecordedDeductions {
  written: number;
  skipped?:
    | 'NO_VISIT_PAYMENT'
    | 'COLLECTION_REVERSAL'
    | 'PREPAYMENT'
    | 'NO_EARNINGS'
    | 'NOTHING_TO_DEDUCT';
}

type EarnedForRefund = {
  id: string;
  appointmentServiceId: string | null;
  staffId: string;
  branchId: string | null;
  agreementId: string | null;
  amount: string;
  currency: string;
  deducted: string;
  sale_amount: string | null;
  refunded_sales: string;
};

/**
 * Records the refund deduction per service line of the refunded visit (FR-022b),
 * only for a SALES refund (OD-12): a collection reversal (the invoice was not
 * fully paid, the money stays owed) and a prepayment refund write nothing.
 * Cumulative and capped: the lines' deductions never exceed what they earned and
 * the refund that completes the visit's full refund deducts the exact remainder.
 */
export async function recordCompensationRefundDeduction(
  m: EntityManager,
  tenantId: string,
  refund: RefundForCompensation,
  payment: { appointmentId: string | null | undefined },
): Promise<RecordedDeductions> {
  const appointmentId = payment.appointmentId;
  if (!appointmentId) return { written: 0, skipped: 'NO_VISIT_PAYMENT' };
  // A collection reversal never touches compensation (OD-12): no read at all.
  if (refund.invoiceEffect === 'RETURN') {
    return { written: 0, skipped: 'COLLECTION_REVERSAL' };
  }

  // Two refunds of one visit (on two payments) complete under different payment
  // locks: serialise them per visit so the cumulative maths never sees stale data.
  await m.query(`SELECT pg_advisory_xact_lock(hashtext($1), hashtext($2))`, [
    `comp:visit:${tenantId}`,
    appointmentId,
  ]);

  const earned = (await m.query(
    `SELECT e."id", e."appointmentServiceId", e."staffId", e."branchId", e."agreementId",
            e."amount", e."currency",
            COALESCE((SELECT SUM(-d."amount") FROM "compensation_entries" d
                       WHERE d."tenantId" = e."tenantId" AND d."reverses_entry_id" = e."id"
                         AND d."kind" = 'REFUND_DEDUCTION'), 0) AS deducted,
            (SELECT cs."amount" FROM "consultation_sales" cs
              WHERE cs."tenantId" = e."tenantId" AND cs."appointmentId" = e."appointmentId") AS sale_amount,
            (SELECT COALESCE(SUM(r."amount"), 0)
               FROM "refunds" r JOIN "payments" p ON p."id" = r."paymentId"
              WHERE r."tenantId" = e."tenantId" AND p."appointmentId" = e."appointmentId"
                AND r."status" = 'SUCCEEDED' AND r."id" <> $3
                AND r."invoice_effect" IS DISTINCT FROM 'RETURN'
                -- a refund made before the visit was completed was never a refund of its sale
                AND COALESCE(r."completed_at", r."created_at") >=
                    (SELECT ap."completed_at" FROM "appointments" ap WHERE ap."id" = e."appointmentId")) AS refunded_sales
       FROM "compensation_entries" e
      WHERE e."tenantId" = $1 AND e."appointmentId" = $2 AND e."kind" = 'EARNED'
      ORDER BY e."created_at", e."id"`,
    [tenantId, appointmentId, refund.id],
  )) as EarnedForRefund[];
  if (earned.length === 0) return { written: 0, skipped: 'NO_EARNINGS' };

  const saleCents = earned[0].sale_amount ? toCents(earned[0].sale_amount) : 0;
  const cls = classifyRefund({
    invoiceEffect: refund.invoiceEffect,
    hasRecognisedVisitSale: earned[0].sale_amount !== null,
    hasIssuedNonVisitInvoice: false,
  });
  if (cls !== REFUND_CLASS.SALES) {
    return { written: 0, skipped: 'PREPAYMENT' };
  }
  const cumulative = toCents(earned[0].refunded_sales) + refund.amountCents;

  const deductions = cumulativeRefundDeductions({
    earnedCents: earned.map((e) => toCents(e.amount)),
    deductedCents: earned.map((e) => toCents(e.deducted)),
    visitValueCents: saleCents,
    refundedCents: cumulative,
  });
  const rows = earned
    .map((e, i) => ({ e, cents: deductions[i] }))
    .filter((r) => r.cents > 0);
  if (rows.length === 0) return { written: 0, skipped: 'NOTHING_TO_DEDUCT' };

  const tz = await queryReportingTimezone(m, tenantId);
  const when = await assertFinancialDateOpen(
    m,
    tenantId,
    localDate(tz, refund.completedAt),
    'shift',
  );
  const ratio = Math.min(1, refund.amountCents / saleCents);
  const cumulativeRatio = Math.min(1, cumulative / saleCents);

  const params: unknown[] = [
    tenantId,
    when.date,
    when.originalDate,
    refund.id,
    appointmentId,
  ];
  const values = rows.map(({ e, cents }) => {
    const snapshot = {
      refundClass: REFUND_CLASS.SALES,
      ratio: Number(ratio.toFixed(6)),
      cumulativeRatio: Number(cumulativeRatio.toFixed(6)),
      refundAmount: fromCents(refund.amountCents),
      visitValue: fromCents(saleCents),
      earnedEntryId: e.id,
      earnedAmount: Number(e.amount),
      computedAmount: -fromCents(cents),
      currency: e.currency.trim(),
    };
    params.push(
      e.staffId,
      e.branchId,
      -fromCents(cents),
      e.currency.trim(),
      e.appointmentServiceId,
      e.agreementId,
      e.id,
      JSON.stringify(snapshot),
      `refund:${refund.id}:line:${e.appointmentServiceId ?? e.id}`,
    );
    const n = params.length;
    return `($1, $${n - 8}, $${n - 7}, 'REFUND_DEDUCTION', $${n - 6}, $${n - 5}, $2, $3, $5, $${n - 4}, $4, $${n - 3}, $${n - 2}, $${n - 1}::jsonb, $${n})`;
  });
  const inserted = (await m.query(
    `INSERT INTO "compensation_entries"
       ("tenantId", "staffId", "branchId", "kind", "amount", "currency", "earned_on",
        "original_earned_on", "appointmentId", "appointmentServiceId", "refundId",
        "agreementId", "reverses_entry_id", "snapshot", "source_key")
     VALUES ${values.join(', ')}
     ON CONFLICT ("tenantId", "source_key") DO NOTHING
     RETURNING "id"`,
    params,
  )) as unknown[];
  const written = Array.isArray(inserted[0])
    ? (inserted[0] as unknown[]).length
    : inserted.length;
  if (written > 0) scheduleFinanceCacheBust(m, tenantId);
  return { written };
}
