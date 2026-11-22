/**
 * The one definition of "money <-> integer minor units" and 2-dp rounding.
 *
 * Every currency the platform charges in today has 2 minor digits
 * (`modules/payments/payments.constants.ts` FIN-X6 deliberately excludes the
 * 3-decimal KWD/BHD/OMR/JOD). If one is ever enabled, THIS is the file that
 * must become currency-aware, so no module may keep a private `* 100`.
 *
 * Dependency-free on purpose: payments, sales, tenant targets and the
 * dashboards all import it without coupling to each other.
 */

/** Major units (`12.30`, or a numeric(14,2) string) -> integer minor units. */
export const toCents = (v: number | string): number =>
  Math.round(Number(v) * 100);

/** Integer minor units -> major units. */
export const fromCents = (c: number): number => c / 100;

/** Round monetary/decimal values to 2 dp (avoids float drift in sums). */
export const round2 = (n: number): number => Math.round(Number(n) * 100) / 100;

// ── Financial Management helpers (spec 018, FR-085 / OD-15) ─────────────────
// Integer-minor-unit arithmetic only. BigInt is used for the intermediate
// products so a 14-digit amount times a day count or a weight can never lose
// precision to a float.

/**
 * Round a (possibly fractional) number of minor units to an integer, half
 * AWAY from zero: 100.5 -> 101 and -100.5 -> -101, so a refund deduction
 * mirrors the earning it reverses. A tiny epsilon absorbs binary float noise
 * (e.g. 100.49999999999999 coming from `1.005 * 100`).
 */
export const roundHalfUpCents = (cents: number): number => {
  if (!Number.isFinite(cents)) {
    throw new RangeError('roundHalfUpCents: value must be finite');
  }
  const magnitude = Math.floor(Math.abs(cents) + 0.5 + 1e-9);
  return cents < 0 ? -magnitude : magnitude;
};

const assertNonNegativeSafeInt = (label: string, n: number): void => {
  if (!Number.isSafeInteger(n) || n < 0) {
    throw new RangeError(`${label} must be a non-negative integer`);
  }
};

/**
 * Split `totalCents` across `weights` so the parts ALWAYS sum to `totalCents`
 * exactly. Each part is the floor of its proportional share; the whole
 * remainder goes to the largest weight, ties to the first by input order
 * (spec FR-085, plan R5). All-zero weights put the whole total on the first
 * part. Weights must be non-negative integers (convert percentages to basis
 * points first).
 */
export const allocateLargestRemainder = (
  totalCents: number,
  weights: readonly number[],
): number[] => {
  assertNonNegativeSafeInt('totalCents', totalCents);
  if (weights.length === 0) {
    throw new RangeError('allocateLargestRemainder: at least one weight');
  }
  weights.forEach((w) => assertNonNegativeSafeInt('weight', w));

  const sum = weights.reduce((a, w) => a + BigInt(w), 0n);
  if (sum === 0n) return weights.map((_, i) => (i === 0 ? totalCents : 0));

  const total = BigInt(totalCents);
  const parts = weights.map((w) => (total * BigInt(w)) / sum);
  const remainder = total - parts.reduce((a, p) => a + p, 0n);

  let largest = 0;
  weights.forEach((w, i) => {
    if (w > weights[largest]) largest = i;
  });
  parts[largest] += remainder;
  return parts.map((p) => Number(p));
};

/**
 * A monthly amount for the days actually covered (OD-15): half-up of
 * `amountCents * coveredDays / daysInMonth`. Covering the whole month returns
 * the amount unchanged.
 */
export const prorateMonthly = (
  amountCents: number,
  coveredDays: number,
  daysInMonth: number,
): number => {
  assertNonNegativeSafeInt('amountCents', amountCents);
  assertNonNegativeSafeInt('coveredDays', coveredDays);
  if (!Number.isInteger(daysInMonth) || daysInMonth < 28 || daysInMonth > 31) {
    throw new RangeError('daysInMonth must be 28..31');
  }
  if (coveredDays > daysInMonth) {
    throw new RangeError('coveredDays cannot exceed daysInMonth');
  }
  if (coveredDays === daysInMonth) return amountCents;
  const days = BigInt(daysInMonth);
  const numerator = BigInt(amountCents) * BigInt(coveredDays);
  return Number((numerator * 2n + days) / (days * 2n));
};
