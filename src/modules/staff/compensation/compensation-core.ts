import type { EntityManager } from 'typeorm';

import { AppError, ErrorCode } from '../../../common/errors';
import { toCents } from '../../../common/utils/money.util';

/** Shared plain helpers of the compensation services (spec 018, §2.5). */

/** `YYYY-MM-DD` of a `date` column, whatever the driver returned. */
export const ymd = (v: string | Date): string =>
  typeof v === 'string'
    ? v.slice(0, 10)
    : `${v.getFullYear()}-${String(v.getMonth() + 1).padStart(2, '0')}-${String(v.getDate()).padStart(2, '0')}`;

/** The clinic currency — one reader for all finance code (audit S-01). */
export { readClinicCurrency } from '../../tenant/tenant-locale.defaults';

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
 * currency. The ONE definition: statements' closing and the payout execution
 * check agree because they sum the same two tables.
 *
 * With `before`, the same balance as it stood at the start of that clinic-local
 * day (a statement's opening balance): entries earned before the date, payouts
 * executed before it in the clinic's zone `tz`.
 */
export async function pendingCents(
  m: Pick<EntityManager, 'query'>,
  tenantId: string,
  staffId: string,
  currency: string,
  before?: { date: string; tz: string },
): Promise<number> {
  const [row] = (await m.query(
    `SELECT (SELECT COALESCE(SUM("amount"), 0) FROM "compensation_entries"
              WHERE "tenantId" = $1 AND "staffId" = $2 AND "currency" = $3
                AND ($4::date IS NULL OR "earned_on" < $4::date)) AS earned,
            (SELECT COALESCE(SUM("amount"), 0) FROM "compensation_payouts"
              WHERE "tenantId" = $1 AND "staffId" = $2 AND "currency" = $3
                AND "status" = 'EXECUTED'
                AND ($4::date IS NULL
                     OR ("executed_at" AT TIME ZONE $5::text)::date < $4::date)) AS paid`,
    [tenantId, staffId, currency, before?.date ?? null, before?.tz ?? null],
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
