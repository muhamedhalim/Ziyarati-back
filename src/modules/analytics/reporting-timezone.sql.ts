import {
  DEFAULT_REPORTING_TIMEZONE,
  isValidTimeZone,
} from './analytics.constants';

/** Anything with a Postgres `query(sql, params)` — a DataSource, an EntityManager. */
interface Db {
  query(sql: string, params?: unknown[]): Promise<any>;
}

/**
 * The clinic's reporting timezone — whose calendar days every financial range,
 * bucket and aging age is counted in. The ONE rule (a LEAF file: plain function
 * over `query()`): the timezone shared by most of the clinic's active branches
 * (ties broken alphabetically), else the tenant's default, else Asia/Riyadh.
 * `AnalyticsAggregationService.resolveReportingTimezone` and the receivables
 * queries both call it, so the Invoices tab and the Financial tab can never age
 * an invoice on different days.
 */
export async function queryReportingTimezone(
  db: Db,
  tenantId: string,
): Promise<string> {
  const rows: Array<{
    tenant_tz: string | null;
    branch_tz: string | null;
    n: string;
  }> = await db.query(
    `SELECT t.default_timezone AS tenant_tz, b.timezone AS branch_tz, COUNT(b.id) AS n
       FROM tenants t
       LEFT JOIN branches b
         ON b."tenantId" = t.id AND b.is_active = true AND b.deleted_at IS NULL
      WHERE t.id = $1
      GROUP BY t.default_timezone, b.timezone`,
    [tenantId],
  );
  const branchZones = rows
    .filter((r) => r.branch_tz && isValidTimeZone(r.branch_tz))
    .sort(
      (a, b) =>
        Number(b.n) - Number(a.n) ||
        (a.branch_tz as string).localeCompare(b.branch_tz as string),
    );
  if (branchZones.length > 0) return branchZones[0].branch_tz as string;
  const tenantTz = rows[0]?.tenant_tz;
  return isValidTimeZone(tenantTz) ? tenantTz : DEFAULT_REPORTING_TIMEZONE;
}
