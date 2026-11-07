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
