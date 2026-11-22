import type { EntityManager } from 'typeorm';

/**
 * Closed-month snapshot reader (spec 018, Q3 / R12). LEAF file: nothing here
 * calls analytics — the month-close orchestrator (FinancePeriodsModule) is the
 * only writer; analytics reads closed months through this function.
 */
export interface ClosedSnapshot {
  period: string;
  /** Base aggregate rows at the grain of R12, plus month-end balances and receivables. */
  snapshot: Record<string, unknown>;
  version: number;
  closedAt: Date | null;
}

export async function readClosedSnapshot(
  m: EntityManager,
  tenantId: string,
  period: string,
): Promise<ClosedSnapshot | null> {
  const rows = (await m.query(
    `SELECT "period", "snapshot", "version", "closed_at"
       FROM "financial_periods"
      WHERE "tenantId" = $1 AND "period" = $2 AND "status" = 'CLOSED'`,
    [tenantId, period],
  )) as Array<{
    period: string;
    snapshot: Record<string, unknown>;
    version: number;
    closed_at: Date | null;
  }>;
  const r = rows[0];
  if (!r) return null;
  return {
    period: r.period,
    snapshot: r.snapshot,
    version: r.version,
    closedAt: r.closed_at,
  };
}

/**
 * The CLOSED months between two `YYYY-MM` periods (inclusive), oldest first —
 * ONE statement. A REOPENED month is open again and is not listed.
 */
export async function listClosedPeriods(
  m: Pick<EntityManager, 'query'>,
  tenantId: string,
  fromPeriod: string,
  toPeriod: string,
): Promise<string[]> {
  const rows = (await m.query(
    `SELECT "period" FROM "financial_periods"
      WHERE "tenantId" = $1 AND "status" = 'CLOSED'
        AND "period" BETWEEN $2 AND $3
      ORDER BY "period"`,
    [tenantId, fromPeriod, toPeriod],
  )) as Array<{ period: string }>;
  return rows.map((r) => r.period);
}

/** Several closed snapshots in ONE statement (`period` ascending). */
export async function readClosedSnapshots(
  m: Pick<EntityManager, 'query'>,
  tenantId: string,
  periods: readonly string[],
): Promise<ClosedSnapshot[]> {
  if (periods.length === 0) return [];
  const rows = (await m.query(
    `SELECT "period", "snapshot", "version", "closed_at"
       FROM "financial_periods"
      WHERE "tenantId" = $1 AND "status" = 'CLOSED' AND "period" = ANY($2::text[])
      ORDER BY "period"`,
    [tenantId, [...periods]],
  )) as Array<{
    period: string;
    snapshot: Record<string, unknown>;
    version: number;
    closed_at: Date | null;
  }>;
  return rows.map((r) => ({
    period: r.period,
    snapshot: r.snapshot,
    version: r.version,
    closedAt: r.closed_at,
  }));
}
