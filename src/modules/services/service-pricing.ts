import { fromCents, toCents } from '../../common/utils/money.util';

/**
 * THE one definition of "what does this service cost right now".
 *
 * ORIGINAL vs EFFECTIVE. `services.base_price` (or a branch's `service_prices`
 * row) is the official ORIGINAL price and is never modified by a promotion. A
 * promotion (`promo_price` inside `[promo_starts_at, promo_ends_at)`) only
 * changes the EFFECTIVE price, and only while `at` is inside the window.
 *
 * TIME. The window is compared as absolute instants (timestamptz ↔ JS Date,
 * both UTC), never as clinic wall-clock strings, so the API, the worker and
 * the database agree regardless of their own timezone settings. Start is
 * inclusive, end exclusive: at exactly `promo_ends_at` the original price is
 * back.
 *
 * NO JOB DEPENDENCY. Because the price is derived from `at` on every read and
 * every booking, a promotion starts and ends exactly on time even if the
 * boundary sweep (`ServicePromotionSweepService`) is late, down, or runs twice
 * — the sweep only does side effects.
 *
 * BRANCH PRICES (decision D3). A promotion is never applied on top of a branch
 * price: `ServiceService` refuses to save one for a branch-priced service, and
 * this resolver ignores it defensively if a branch price is present anyway.
 */

/** The promotion fields as they come off a `services` row (decimals may be strings). */
export interface PromotionFields {
  base_price?: number | string | null;
  promo_price?: number | string | null;
  promo_starts_at?: Date | string | null;
  promo_ends_at?: Date | string | null;
}

export type PromotionState = 'NONE' | 'SCHEDULED' | 'ACTIVE' | 'EXPIRED';

export interface PromotionView {
  price: number;
  startsAt: string;
  endsAt: string;
  state: Exclude<PromotionState, 'NONE'>;
}

export interface EffectivePrice {
  /** The official price at this branch (branch price, else base). NULL when the service has none. */
  originalPrice: number | null;
  /** What a booking made at `at` is charged. Equals `originalPrice` unless an offer is ACTIVE. */
  effectivePrice: number | null;
  /** True only while an offer is applied to `effectivePrice`. */
  promotionApplied: boolean;
}

const toDate = (v: Date | string | null | undefined): Date | null =>
  v == null ? null : v instanceof Date ? v : new Date(v);

const toMoney = (v: number | string | null | undefined): number | null =>
  v == null || v === '' ? null : fromCents(toCents(v));

/** Where `at` falls relative to the service's promotion window. */
export function promotionState(
  s: PromotionFields,
  at: Date = new Date(),
): PromotionState {
  const price = toMoney(s.promo_price);
  const start = toDate(s.promo_starts_at);
  const end = toDate(s.promo_ends_at);
  if (price == null || !start || !end) return 'NONE';
  const t = at.getTime();
  if (t < start.getTime()) return 'SCHEDULED';
  if (t >= end.getTime()) return 'EXPIRED';
  return 'ACTIVE';
}

/** The promotion as the API shows it (null when the service has none configured). */
export function promotionView(
  s: PromotionFields,
  at: Date = new Date(),
): PromotionView | null {
  const state = promotionState(s, at);
  if (state === 'NONE') return null;
  return {
    price: toMoney(s.promo_price)!,
    startsAt: toDate(s.promo_starts_at)!.toISOString(),
    endsAt: toDate(s.promo_ends_at)!.toISOString(),
    state,
  };
}

/**
 * Effective price of one service at `at`.
 * `branchPrice` is the active `service_prices` price at the booking branch, if any.
 */
export function resolveEffectivePrice(
  s: PromotionFields,
  at: Date = new Date(),
  branchPrice?: number | string | null,
): EffectivePrice {
  const branch = toMoney(branchPrice);
  if (branch != null) {
    return {
      originalPrice: branch,
      effectivePrice: branch,
      promotionApplied: false,
    };
  }
  const base = toMoney(s.base_price);
  const promo = toMoney(s.promo_price);
  if (
    base != null &&
    promo != null &&
    promo > 0 &&
    promo < base &&
    promotionState(s, at) === 'ACTIVE'
  ) {
    return {
      originalPrice: base,
      effectivePrice: promo,
      promotionApplied: true,
    };
  }
  return { originalPrice: base, effectivePrice: base, promotionApplied: false };
}

/**
 * SQL twin of `resolveEffectivePrice` for set-based reads (catalog listings,
 * public discovery). `alias` is the `services` alias, `atParam` a timestamptz
 * expression (`now()` or a bound parameter). Branch prices are handled by the
 * caller exactly as before (`COALESCE(sp.price, <this>)`).
 */
export function effectivePriceSql(alias = 's', atParam = 'now()'): string {
  return `(CASE WHEN ${alias}."promo_price" IS NOT NULL
              AND ${alias}."promo_starts_at" <= ${atParam}
              AND ${alias}."promo_ends_at" > ${atParam}
            THEN ${alias}."promo_price" ELSE ${alias}."base_price" END)`;
}

/** Sum of money values in integer cents (no float drift), back in major units. */
export function sumMoney(values: Array<number | string>): number {
  return fromCents(values.reduce<number>((acc, v) => acc + toCents(v), 0));
}
