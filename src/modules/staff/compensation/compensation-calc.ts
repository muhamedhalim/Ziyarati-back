import {
  allocateLargestRemainder,
  prorateMonthly,
} from '../../../common/utils/money.util';
import { allocateVisitLines } from '../../consultation-sales/sale-line-allocation';

/**
 * Doctor compensation arithmetic (spec 018, FR-020a/022/022b/023). PURE: integer
 * minor units only, no database, no clock — the earning hook, the refund
 * deduction and the month-close proration all call these, so a figure can never
 * be computed two ways (LXXVI). BigInt is used for the products so a 14-digit
 * amount times a rate cannot lose precision to a float.
 */

export type TermScope = 'DEFAULT' | 'SERVICE';
export type TermKind = 'PERCENT' | 'FIXED_PER_LINE';

export interface AgreementTerm {
  scope: TermScope;
  serviceId: string | null;
  kind: TermKind;
  /** PERCENT: hundredths of a percent (30% = 3000). FIXED_PER_LINE: minor units. */
  valueUnits: number;
}

export interface VisitLine {
  /** `appointment_services.id`. */
  id: string;
  serviceId: string | null;
  priceCents: number;
}

export interface EarnedLine {
  appointmentServiceId: string;
  serviceId: string | null;
  /** The line's value after the visit discount (FR-003a). */
  eligibleCents: number;
  /** NULL = no applicable rule. */
  termScope: TermScope | null;
  termKind: TermKind | null;
  /** PERCENT: the percentage; FIXED_PER_LINE: the fixed amount (major units). NULL when unmatched. */
  rate: number | null;
  computedCents: number;
  unmatched: boolean;
  /** Why the line earned 0 although it has a rule or none: a closed vocabulary for the statement. */
  unmatchedReason: 'NO_RULE' | 'CURRENCY_MISMATCH' | null;
}

/** Converts a major-unit decimal (`30`, `12.5`, `"100.00"`) to the term's stored `valueUnits`. */
export function termValueUnits(kind: TermKind, value: number | string): number {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) {
    throw new RangeError('term value must be a non-negative number');
  }
  // PERCENT in hundredths of a percent, FIXED in cents: both are value × 100.
  const units = Math.round(n * 100);
  if (kind === 'PERCENT' && units > 10_000) {
    throw new RangeError('a percentage cannot exceed 100');
  }
  return units;
}

/** The rule for a line: its service's own term, else the doctor's DEFAULT term (FR-020a). */
export function pickTerm(
  terms: readonly AgreementTerm[],
  serviceId: string | null,
): AgreementTerm | null {
  if (serviceId) {
    const own = terms.find(
      (t) => t.scope === 'SERVICE' && t.serviceId === serviceId,
    );
    if (own) return own;
  }
  return terms.find((t) => t.scope === 'DEFAULT') ?? null;
}

/** Half-up of `cents × units / 10000` (units = hundredths of a percent), in BigInt. */
export function percentOfCents(cents: number, units: number): number {
  if (cents < 0 || units < 0) {
    throw new RangeError('percentOfCents: non-negative inputs only');
  }
  return Number((BigInt(cents) * BigInt(units) * 2n + 10_000n) / 20_000n);
}

/**
 * What each service line of a completed visit earns.
 *
 * `totalCents` is the visit's sale amount (`appointments.total_amount`, already
 * after the promotion — the only discount a visit has, T1), spread over the
 * lines by the ONE allocation rule `allocateVisitLines`. A zero-value visit
 * allocates 0 to every line, so percentage terms earn 0 and fixed terms still
 * pay per line (FR-020b). `valueInAgreementCurrency` is false when the visit was
 * priced in another currency: its percentage cannot be applied (no conversion
 * exists), but a fixed amount — which is in the agreement's currency — still can.
 */
export function computeEarnedLines(input: {
  totalCents: number;
  lines: readonly VisitLine[];
  terms: readonly AgreementTerm[];
  valueInAgreementCurrency?: boolean;
}): EarnedLine[] {
  const { lines, terms } = input;
  if (lines.length === 0) return [];
  const sameCurrency = input.valueInAgreementCurrency !== false;
  const shares = allocateVisitLines(
    Math.max(0, input.totalCents),
    lines.map((l) => ({ priceCents: Math.max(0, l.priceCents) })),
  );
  return lines.map((line, i) => {
    const eligibleCents = shares[i];
    const term = pickTerm(terms, line.serviceId);
    const base = {
      appointmentServiceId: line.id,
      serviceId: line.serviceId,
      eligibleCents,
    };
    if (!term) {
      return {
        ...base,
        termScope: null,
        termKind: null,
        rate: null,
        computedCents: 0,
        unmatched: true,
        unmatchedReason: 'NO_RULE' as const,
      };
    }
    if (term.kind === 'PERCENT' && !sameCurrency) {
      return {
        ...base,
        termScope: term.scope,
        termKind: term.kind,
        rate: term.valueUnits / 100,
        computedCents: 0,
        unmatched: true,
        unmatchedReason: 'CURRENCY_MISMATCH' as const,
      };
    }
    return {
      ...base,
      termScope: term.scope,
      termKind: term.kind,
      rate: term.valueUnits / 100,
      computedCents:
        term.kind === 'PERCENT'
          ? percentOfCents(eligibleCents, term.valueUnits)
          : term.valueUnits,
      unmatched: false,
      unmatchedReason: null,
    };
  });
}

/**
 * The refund deduction per line (FR-022b). Cumulative, so the parts of several
 * refunds add up exactly and the refund that completes the visit's full refund
 * deducts the exact remainder, never more than was earned:
 *
 *   target(line) = earned                      when refunded ≥ visit value
 *                = half-up(earned × refunded ÷ visit value)   otherwise
 *   deduction    = max(target − already deducted, 0)
 *
 * `refundedCents` is the cumulative amount of SALES refunds of the visit
 * INCLUDING the one being processed. Arrays are index-aligned.
 */
export function cumulativeRefundDeductions(input: {
  earnedCents: readonly number[];
  deductedCents: readonly number[];
  visitValueCents: number;
  refundedCents: number;
}): number[] {
  const { earnedCents, deductedCents, visitValueCents, refundedCents } = input;
  if (visitValueCents <= 0 || refundedCents <= 0) {
    return earnedCents.map(() => 0);
  }
  return earnedCents.map((earned, i) => {
    const already = deductedCents[i] ?? 0;
    if (earned <= 0) return 0;
    const target =
      refundedCents >= visitValueCents
        ? earned
        : Number(
            (BigInt(earned) * BigInt(refundedCents) * 2n +
              BigInt(visitValueCents)) /
              (BigInt(visitValueCents) * 2n),
          );
    return Math.max(0, Math.min(earned, target) - already);
  });
}

// ─────────────────────────── periodic and minimum terms ────────────────────── //

export interface AgreementVersionTerms {
  agreementId: string;
  /** Clinic-local `YYYY-MM-DD`. */
  effectiveFrom: string;
  periodicCents: number | null;
  minimumCents: number | null;
}

export interface ProratedPart {
  agreementId: string;
  effectiveFrom: string;
  coveredDays: number;
  monthlyCents: number;
  proratedCents: number;
}

export interface ProratedTerm {
  daysInMonth: number;
  totalCoveredDays: number;
  parts: ProratedPart[];
  /** Σ of the parts, each rounded half-up on its own covered days (OD-15). */
  totalCents: number;
}

const pad2 = (n: number) => String(n).padStart(2, '0');

/** Days in a `YYYY-MM` calendar month. */
export function daysInPeriod(period: string): number {
  const m = /^(\d{4})-(0[1-9]|1[0-2])$/.exec(period);
  if (!m) throw new RangeError(`daysInPeriod: expected YYYY-MM, got ${period}`);
  return new Date(Date.UTC(Number(m[1]), Number(m[2]), 0)).getUTCDate();
}

/**
 * Each monthly amount prorated by the days it actually covers in `period`
 * (OD-15, FR-023). A version covers a day when it is the version in force on
 * that day AND the day is on or after the compensation tracking start. Versions
 * are non-overlapping by construction: version i covers from its
 * `effectiveFrom` until the day before the next version starts, so a version
 * that carries no amount ends the coverage of the previous one ("stopping a
 * doctor's periodic pay means creating a version without it").
 *
 * `kind` selects which amount is prorated: the periodic salary or the minimum.
 */
export function prorateTerm(input: {
  period: string;
  /** Versions of ONE doctor in any order. */
  versions: readonly AgreementVersionTerms[];
  /** Clinic-local `YYYY-MM-DD` of the compensation go-live (inclusive). */
  trackingStartDate: string;
  kind: 'periodic' | 'minimum';
}): ProratedTerm {
  const days = daysInPeriod(input.period);
  const sorted = [...input.versions].sort((a, b) =>
    a.effectiveFrom.localeCompare(b.effectiveFrom),
  );
  const first = `${input.period}-01`;
  const last = `${input.period}-${pad2(days)}`;
  const parts: ProratedPart[] = [];
  let totalCovered = 0;
  let totalCents = 0;
  sorted.forEach((v, i) => {
    const monthly =
      input.kind === 'periodic' ? v.periodicCents : v.minimumCents;
    if (!monthly || monthly <= 0) return;
    const nextStart = sorted[i + 1]?.effectiveFrom ?? null;
    // Inclusive bounds of the days this version is in force within the month.
    let start = v.effectiveFrom > first ? v.effectiveFrom : first;
    if (input.trackingStartDate > start) start = input.trackingStartDate;
    let end = last;
    if (nextStart && nextStart <= last) {
      // The day before the next version starts.
      const d = new Date(`${nextStart}T00:00:00Z`);
      d.setUTCDate(d.getUTCDate() - 1);
      end = d.toISOString().slice(0, 10);
    }
    if (start > last || end < first || start > end) return;
    const covered = Number(end.slice(8, 10)) - Number(start.slice(8, 10)) + 1;
    const prorated = prorateMonthly(monthly, covered, days);
    parts.push({
      agreementId: v.agreementId,
      effectiveFrom: v.effectiveFrom,
      coveredDays: covered,
      monthlyCents: monthly,
      proratedCents: prorated,
    });
    totalCovered += covered;
    totalCents += prorated;
  });
  return {
    daysInMonth: days,
    totalCoveredDays: totalCovered,
    parts,
    totalCents,
  };
}

/**
 * The minimum top-up (FR-023, OD-4): max(prorated minimum − (earned + refund
 * deductions of the month), 0). Manual adjustments and periodic amounts are
 * excluded from the comparison.
 */
export function minimumTopUpCents(
  proratedMinimumCents: number,
  earnedPlusDeductionsCents: number,
): number {
  return Math.max(proratedMinimumCents - earnedPlusDeductionsCents, 0);
}

export { allocateLargestRemainder };
