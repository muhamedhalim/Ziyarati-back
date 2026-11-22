import { fromCents, toCents } from '../../../common/utils/money.util';
import { todayInZone } from '../../analytics/analytics.constants';
import {
  daysInPeriod,
  minimumTopUpCents,
  prorateTerm,
  type AgreementVersionTerms,
  type ProratedPart,
} from './compensation-calc';
import { ymd } from './compensation-core';

/**
 * The periodic amount and the monthly minimum, posted by the month close
 * (spec 018, FR-023, R12, OD-4, OD-15, task T110). Plain function over the
 * caller's `EntityManager`: it runs inside the close transaction, under the
 * exclusive period lock.
 *
 * For every doctor and every agreement version in force during the month:
 *  - PERIODIC = the version's `periodic_amount` prorated by the days it covers
 *    (a day is covered when the version is in force AND the day is on or after
 *    the compensation tracking start);
 *  - MINIMUM_TOPUP = max(0, prorated minimum − (EARNED + REFUND_DEDUCTION of the
 *    month)) — manual adjustments and periodic amounts are excluded (OD-4).
 *
 * Both entries are dated the LAST day of the month and keyed
 * `periodic:{staff}:{YYYY-MM}` / `minimum:{staff}:{YYYY-MM}` with
 * `ON CONFLICT DO NOTHING`, so a re-close of a reopened month adds nothing.
 * Set-based: three statements however many doctors there are.
 */

export interface PostedPeriodTerms {
  /** Doctors that got a PERIODIC entry on this call. */
  periodic: number;
  /** Doctors that got a MINIMUM_TOPUP entry on this call. */
  minimumTopUp: number;
  /** Σ of the entries inserted on this call, in integer cents. */
  totalCents: number;
}

type VersionRow = {
  id: string;
  staffId: string;
  effective_from: string | Date;
  periodic_amount: string | null;
  monthly_minimum: string | null;
};

type EarnedRow = { staffId: string; earned: string };

interface Pending {
  staffId: string;
  kind: 'PERIODIC' | 'MINIMUM_TOPUP';
  cents: number;
  agreementId: string;
  sourceKey: string;
  snapshot: Record<string, unknown>;
}

const partSnapshot = (p: ProratedPart) => ({
  agreementId: p.agreementId,
  effectiveFrom: p.effectiveFrom,
  coveredDays: p.coveredDays,
  monthlyAmount: fromCents(p.monthlyCents),
  proratedAmount: fromCents(p.proratedCents),
});

/** Anything with a Postgres `query(sql, params)` — an EntityManager, a DataSource. */
interface Db {
  query(sql: string, params?: unknown[]): Promise<any>;
}

export async function postPeriodTerms(
  m: Db,
  input: {
    tenantId: string;
    /** `YYYY-MM`. */
    period: string;
    currency: string;
    timezone: string;
    /** The compensation go-live; NULL = not released, so nothing is posted. */
    trackingStartedAt: Date | null;
    actorId: string | null;
  },
): Promise<PostedPeriodTerms> {
  const none: PostedPeriodTerms = { periodic: 0, minimumTopUp: 0, totalCents: 0 };
  if (input.trackingStartedAt === null) return none;

  const { tenantId, period, currency } = input;
  const days = daysInPeriod(period);
  const first = `${period}-01`;
  const last = `${period}-${String(days).padStart(2, '0')}`;
  const trackingStartDate = todayInZone(
    input.timezone,
    input.trackingStartedAt,
  );

  // Every version up to the end of the month for doctors that have a periodic or
  // a minimum amount anywhere in their history up to then (one statement).
  const versions = (await m.query(
    `SELECT ca."id", ca."staffId", ca."effective_from", ca."periodic_amount", ca."monthly_minimum"
       FROM "compensation_agreements" ca
      WHERE ca."tenantId" = $1 AND ca."currency" = $2 AND ca."effective_from" <= $3::date
        AND ca."staffId" IN (
          SELECT x."staffId" FROM "compensation_agreements" x
           WHERE x."tenantId" = $1 AND x."currency" = $2 AND x."effective_from" <= $3::date
             AND (x."periodic_amount" > 0 OR x."monthly_minimum" > 0))`,
    [tenantId, currency, last],
  )) as VersionRow[];
  if (versions.length === 0) return none;

  const byStaff = new Map<string, AgreementVersionTerms[]>();
  for (const v of versions) {
    const list = byStaff.get(v.staffId) ?? [];
    list.push({
      agreementId: v.id,
      effectiveFrom: ymd(v.effective_from),
      periodicCents: v.periodic_amount === null ? null : toCents(v.periodic_amount),
      minimumCents: v.monthly_minimum === null ? null : toCents(v.monthly_minimum),
    });
    byStaff.set(v.staffId, list);
  }

  const staffIds = [...byStaff.keys()];
  const earnedRows = (await m.query(
    `SELECT "staffId", COALESCE(SUM("amount"), 0) AS earned
       FROM "compensation_entries"
      WHERE "tenantId" = $1 AND "currency" = $2 AND "staffId" = ANY($3::uuid[])
        AND "kind" IN ('EARNED', 'REFUND_DEDUCTION')
        AND "earned_on" BETWEEN $4::date AND $5::date
      GROUP BY "staffId"`,
    [tenantId, currency, staffIds, first, last],
  )) as EarnedRow[];
  const earned = new Map(earnedRows.map((r) => [r.staffId, toCents(r.earned)]));

  const pending: Pending[] = [];
  for (const [staffId, list] of byStaff) {
    const periodic = prorateTerm({
      period,
      versions: list,
      trackingStartDate,
      kind: 'periodic',
    });
    const minimum = prorateTerm({
      period,
      versions: list,
      trackingStartDate,
      kind: 'minimum',
    });
    if (periodic.totalCents > 0) {
      pending.push({
        staffId,
        kind: 'PERIODIC',
        cents: periodic.totalCents,
        agreementId: periodic.parts[periodic.parts.length - 1].agreementId,
        sourceKey: `periodic:${staffId}:${period}`,
        snapshot: {
          monthlyAmount: fromCents(
            periodic.parts.reduce((a, p) => a + p.monthlyCents, 0),
          ),
          coveredDays: periodic.totalCoveredDays,
          daysInMonth: periodic.daysInMonth,
          versions: periodic.parts.map(partSnapshot),
        },
      });
    }
    const topUp = minimumTopUpCents(minimum.totalCents, earned.get(staffId) ?? 0);
    if (minimum.totalCents > 0 && topUp > 0) {
      pending.push({
        staffId,
        kind: 'MINIMUM_TOPUP',
        cents: topUp,
        agreementId: minimum.parts[minimum.parts.length - 1].agreementId,
        sourceKey: `minimum:${staffId}:${period}`,
        snapshot: {
          monthlyAmount: fromCents(
            minimum.parts.reduce((a, p) => a + p.monthlyCents, 0),
          ),
          proratedMinimum: fromCents(minimum.totalCents),
          earnedPlusDeductions: fromCents(earned.get(staffId) ?? 0),
          coveredDays: minimum.totalCoveredDays,
          daysInMonth: minimum.daysInMonth,
          versions: minimum.parts.map(partSnapshot),
        },
      });
    }
  }
  if (pending.length === 0) return none;

  const params: unknown[] = [tenantId, currency, last, period, input.actorId];
  const values = pending.map((p) => {
    params.push(
      p.staffId,
      p.kind,
      fromCents(p.cents),
      p.agreementId,
      JSON.stringify(p.snapshot),
      p.sourceKey,
    );
    const n = params.length;
    return `($1, $${n - 5}, $${n - 4}, $${n - 3}, $2, $3::date, $${n - 2}, $${n - 1}::jsonb, $${n}, $4, $5)`;
  });
  const inserted = (await m.query(
    `INSERT INTO "compensation_entries"
       ("tenantId", "staffId", "kind", "amount", "currency", "earned_on",
        "agreementId", "snapshot", "source_key", "period", "created_by_user_id")
     VALUES ${values.join(', ')}
     ON CONFLICT ("tenantId", "source_key") DO NOTHING
     RETURNING "kind", "amount"`,
    params,
  )) as Array<{ kind: string; amount: string }>;

  const rows = Array.isArray(inserted[0])
    ? (inserted[0] as unknown as Array<{ kind: string; amount: string }>)
    : inserted;
  return {
    periodic: rows.filter((r) => r.kind === 'PERIODIC').length,
    minimumTopUp: rows.filter((r) => r.kind === 'MINIMUM_TOPUP').length,
    totalCents: rows.reduce((a, r) => a + toCents(r.amount), 0),
  };
}
