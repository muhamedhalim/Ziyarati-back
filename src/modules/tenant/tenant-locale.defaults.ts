/**
 * GAP-06 — what a NEW clinic or branch gets when nothing was chosen.
 *
 * ZiyaraTech's market is Saudi Arabia, so an unset locale means Riyadh time and
 * riyals — not UTC/USD, which put working hours, queue day-close, analytics days
 * and reminders three hours off for any clinic that never opened settings.
 * Explicit values (a DTO field, an existing row) always win; this only fills a
 * gap and never rewrites existing data.
 */
import { PLATFORM_TIME_ZONE } from '../scheduling/timezone.util';

/** The platform zone itself — one source (`timezone.util`), not a second literal. */
export const DEFAULT_TENANT_TIMEZONE = PLATFORM_TIME_ZONE;
export const DEFAULT_TENANT_CURRENCY = 'SAR';

/**
 * The clinic currency a stored `tenant_settings.currency` value means: the
 * trimmed value, or the platform default when the row or value is missing.
 * One rule for every reader (booking, invoices, portal), so a clinic without
 * a settings row is never billed in a different currency than it is booked in.
 */
export function clinicCurrencyOrDefault(
  stored: string | null | undefined,
): string {
  return stored?.trim() || DEFAULT_TENANT_CURRENCY;
}
