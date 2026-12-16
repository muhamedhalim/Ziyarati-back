/**
 * GAP-06 — what a NEW clinic or branch gets when nothing was chosen.
 *
 * ZiyaraTech's market is Saudi Arabia, so an unset locale means Riyadh time and
 * riyals — not UTC/USD, which put working hours, queue day-close, analytics days
 * and reminders three hours off for any clinic that never opened settings.
 * Explicit values (a DTO field, an existing row) always win; this only fills a
 * gap and never rewrites existing data.
 */
import type { EntityManager } from 'typeorm';

import { PLATFORM_TIME_ZONE, resolveZone } from '../scheduling/timezone.util';

/** The platform zone itself — one source (`timezone.util`), not a second literal. */
export const DEFAULT_TENANT_TIMEZONE = PLATFORM_TIME_ZONE;
export const DEFAULT_TENANT_CURRENCY = 'SAR';

/**
 * The clinic currency a stored `tenant_settings.currency` value means: the
 * trimmed, upper-cased value, or the clinic default when the row or value is
 * missing. One rule for every reader (booking, invoices, portal, finance), so a
 * clinic without a settings row is never billed in a different currency than
 * it is booked in. Never the platform's billing currency (D6).
 */
export function clinicCurrencyOrDefault(
  stored: string | null | undefined,
): string {
  return (stored?.trim() || DEFAULT_TENANT_CURRENCY).toUpperCase();
}

/**
 * THE clinic currency read (audit S-01, task 2.1): one statement, on the
 * caller's manager/transaction. Replaces the private copies finance, treasury,
 * expenses and staff pay each kept (`?? 'SAR'`, so a blank value used to come
 * back as '').
 */
export async function readClinicCurrency(
  m: Pick<EntityManager, 'query'>,
  tenantId: string,
): Promise<string> {
  const rows = (await m.query(
    `SELECT "currency" FROM "tenant_settings" WHERE "tenant_id" = $1`,
    [tenantId],
  )) as Array<{ currency: string | null }>;
  return clinicCurrencyOrDefault(rows[0]?.currency);
}

/**
 * THE clinic timezone rule (audit S-02): the branch's own zone when one is
 * given and valid, else the clinic's default zone, else the platform zone.
 * Every reader that used to call `resolveZone` on its own lookup calls this.
 */
export function clinicTimezoneOrDefault(
  tenantZone: string | null | undefined,
  branchZone?: string | null,
): string {
  return resolveZone(branchZone?.trim(), tenantZone?.trim());
}
