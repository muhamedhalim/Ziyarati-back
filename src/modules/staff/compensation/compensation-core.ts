import type { EntityManager } from 'typeorm';

import { AppError, ErrorCode } from '../../../common/errors';
import { toCents } from '../../../common/utils/money.util';

/** Shared plain helpers of the compensation services (spec 018, §2.5). */

/** `YYYY-MM-DD` of a `date` column, whatever the driver returned. */
export const ymd = (v: string | Date): string =>
  typeof v === 'string'
    ? v.slice(0, 10)
    : `${v.getFullYear()}-${String(v.getMonth() + 1).padStart(2, '0')}-${String(v.getDate()).padStart(2, '0')}`;

/** The clinic's currency setting (default SAR), upper-cased. */
export async function readClinicCurrency(
  m: Pick<EntityManager, 'query'>,
  tenantId: string,
): Promise<string> {
  const rows = (await m.query(
    `SELECT "currency" FROM "tenant_settings" WHERE "tenant_id" = $1`,
    [tenantId],
  )) as Array<{ currency: string | null }>;
  return (rows[0]?.currency ?? 'SAR').trim().toUpperCase();
}

/** The doctor row of this tenant, or 404 (a foreign tenant's id is indistinguishable from a missing one). */
export async function loadStaff(
  m: Pick<EntityManager, 'query'>,
  tenantId: string,
  staffId: string,
): Promise<{ id: string; name: string | null }> {
  const [row] = (await m.query(
    `SELECT sp."id", u."full_name" AS name FROM "staff_profiles" sp
       LEFT JOIN "users" u ON u."id" = sp."user_id"
      WHERE sp."id" = $1 AND sp."tenantId" = $2`,
    [staffId, tenantId],
  )) as Array<{ id: string; name: string | null }>;
  if (!row) {
    throw new AppError(ErrorCode.NOT_FOUND, {
      message: 'Staff member not found',
    });
  }
  return row;
}

/**
 * The per-doctor compensation lock: serialises payout execution, adjustments and
 * openings of one doctor (`pg_advisory_xact_lock(hash(tenant, staff, 'comp'))`,
 * data-model §2.5). Held until the caller's transaction ends.
 */
export async function lockDoctorLedger(
  m: Pick<EntityManager, 'query'>,
  tenantId: string,
  staffId: string,
): Promise<void> {
  await m.query(`SELECT pg_advisory_xact_lock(hashtext($1), hashtext($2))`, [
    `comp:${tenantId}`,
    staffId,
  ]);
}

/**
 * Pending(staff) = Σ entries − Σ EXECUTED payouts, in integer cents, for one
 * currency. The ONE definition: balances, statements' closing and the payout
 * execution check all agree because they all sum the same two tables.
 */
export async function pendingCents(
  m: Pick<EntityManager, 'query'>,
  tenantId: string,
  staffId: string,
  currency: string,
): Promise<number> {
  const [row] = (await m.query(
    `SELECT (SELECT COALESCE(SUM("amount"), 0) FROM "compensation_entries"
              WHERE "tenantId" = $1 AND "staffId" = $2 AND "currency" = $3) AS earned,
            (SELECT COALESCE(SUM("amount"), 0) FROM "compensation_payouts"
              WHERE "tenantId" = $1 AND "staffId" = $2 AND "currency" = $3
                AND "status" = 'EXECUTED') AS paid`,
    [tenantId, staffId, currency],
  )) as Array<{ earned: string; paid: string }>;
  return toCents(row.earned) - toCents(row.paid);
}

/** Days between two `YYYY-MM-DD` dates, inclusive. */
export function inclusiveDays(from: string, to: string): number {
  return (
    Math.round(
      (Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) /
        86_400_000,
    ) + 1
  );
}
