/**
 * Shared numeric/collection ceilings for DTOs. A value above these cannot fit
 * the column behind it (or is not a plausible input), so it is refused with a
 * 400 instead of surfacing as a database overflow (500).
 */

/** `numeric(14,2)` — the widest money column in the schema. */
export const MONEY_MAX = 999_999_999_999.99;
/** PostgreSQL `integer` ceiling. */
export const INT_MAX = 2_147_483_647;
/** bigint columns are read/written as JS numbers: beyond 2^53-1 precision is lost. */
export const BIGINT_SAFE_MAX = Number.MAX_SAFE_INTEGER;
/** Percentages (commission, fee, discount). */
export const PERCENT_MAX = 100;
/** One service / appointment slot: a full day. */
export const DURATION_MINUTES_MAX = 1440;
/** Units of one invoice line / purchase. */
export const QUANTITY_MAX = 1_000_000;
/** Ids per bulk request (assign / recipients / services). */
export const BULK_IDS_MAX = 1000;
/** Free-text body fields without a stricter product limit. */
export const LONG_TEXT_MAX = 20_000;
/** Notes, bios, descriptions. */
export const MEDIUM_TEXT_MAX = 5_000;
/** URLs stored in the database. */
export const URL_MAX = 2048;
