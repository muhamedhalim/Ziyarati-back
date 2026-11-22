import type { EntityManager } from 'typeorm';

import { AppError, ErrorCode } from '../../common/errors';

/**
 * The financial period lock (spec 018, Q3, R12). LEAF file: plain functions
 * over the caller's `EntityManager`, no Nest module, no other finance import.
 *
 * Every financial write calls {@link assertFinancialDateOpen} FIRST, inside its
 * own transaction. That takes a SHARED transaction-level advisory lock on
 * (tenant, month), so the month-close orchestrator — which takes the same lock
 * EXCLUSIVELY ({@link lockPeriodExclusive}) — waits for in-flight writes, and
 * writes that arrive during a close wait for it (up to 5 s, then a retryable
 * 409 `PERIOD_CLOSING`). The status is read AFTER the lock is held (a separate
 * statement: a snapshot taken before the lock could predate a committed close).
 *
 * The wait is a bounded `pg_try_advisory_xact_lock` poll rather than
 * `SET LOCAL lock_timeout`, because that setting would leak onto the caller's
 * other locks for the rest of its transaction.
 */

export type PeriodLockMode = 'refuse' | 'shift';

export interface PeriodLockResult {
  /** The date to record (clinic-local `YYYY-MM-DD`). */
  date: string;
  /** Set only when the date was shifted out of a closed month. */
  originalDate: string | null;
}

export interface PeriodLockOptions {
  /** Max time to wait for a running close (default 5 s). */
  waitMs?: number;
  /** Poll interval (default 100 ms). */
  pollMs?: number;
}

const DEFAULT_WAIT_MS = 5_000;
const DEFAULT_POLL_MS = 100;
const DATE_RE = /^(\d{4})-(0[1-9]|1[0-2])-(\d{2})$/;
const PERIOD_RE = /^\d{4}-(0[1-9]|1[0-2])$/;

/** `YYYY-MM` of a clinic-local `YYYY-MM-DD` date. */
export function periodOfDate(date: string): string {
  if (!DATE_RE.test(date)) {
    throw new RangeError(`periodOfDate: expected YYYY-MM-DD, got ${date}`);
  }
  return date.slice(0, 7);
}

/** The month after `period` (`2026-12` → `2027-01`). */
export function nextPeriod(period: string): string {
  if (!PERIOD_RE.test(period)) {
    throw new RangeError(`nextPeriod: expected YYYY-MM, got ${period}`);
  }
  const year = Number(period.slice(0, 4));
  const month = Number(period.slice(5, 7));
  return month === 12
    ? `${year + 1}-01`
    : `${year}-${String(month + 1).padStart(2, '0')}`;
}

const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

async function acquire(
  m: EntityManager,
  tenantId: string,
  period: string,
  mode: 'shared' | 'exclusive',
  options: PeriodLockOptions,
): Promise<void> {
  const fn =
    mode === 'shared'
      ? 'pg_try_advisory_xact_lock_shared'
      : 'pg_try_advisory_xact_lock';
  const sql = `SELECT ${fn}(hashtext($1), hashtext($2)) AS locked`;
  const key = `finance:period:${tenantId}`;
  const waitMs = options.waitMs ?? DEFAULT_WAIT_MS;
  const pollMs = options.pollMs ?? DEFAULT_POLL_MS;
  const deadline = Date.now() + waitMs;
  for (;;) {
    const rows = (await m.query(sql, [key, period])) as Array<{
      locked: boolean;
    }>;
    if (rows[0]?.locked) return;
    if (Date.now() >= deadline) {
      throw new AppError(ErrorCode.PERIOD_CLOSING, {
        publicContext: { period, retryable: true },
      });
    }
    await sleep(pollMs);
  }
}

/** Shared lock on (tenant, month) — held until the caller's transaction ends. */
export function lockPeriodShared(
  m: EntityManager,
  tenantId: string,
  period: string,
  options: PeriodLockOptions = {},
): Promise<void> {
  return acquire(m, tenantId, period, 'shared', options);
}

/** Exclusive lock on (tenant, month) — for the month close / reopen workflow. */
export function lockPeriodExclusive(
  m: EntityManager,
  tenantId: string,
  period: string,
  options: PeriodLockOptions = {},
): Promise<void> {
  return acquire(m, tenantId, period, 'exclusive', options);
}

async function isClosed(
  m: EntityManager,
  tenantId: string,
  period: string,
): Promise<boolean> {
  const rows = (await m.query(
    `SELECT 1 FROM "financial_periods"
      WHERE "tenantId" = $1 AND "period" = $2 AND "status" = 'CLOSED'`,
    [tenantId, period],
  )) as unknown[];
  return rows.length > 0;
}

async function latestClosed(
  m: EntityManager,
  tenantId: string,
): Promise<string | null> {
  const rows = (await m.query(
    `SELECT MAX("period") AS period FROM "financial_periods"
      WHERE "tenantId" = $1 AND "status" = 'CLOSED'`,
    [tenantId],
  )) as Array<{ period: string | null }>;
  return rows[0]?.period ?? null;
}

/**
 * Asserts that a financial date may still be written.
 *
 * - `refuse` (user-entered dates): a date in a CLOSED month → 409 `PERIOD_CLOSED`.
 * - `shift` (automatic events — refunds, payouts, recurring expenses): the date
 *   moves to the first day of the first open month and the original is
 *   returned, so a closed month never changes (SC-009).
 *
 * Months close strictly in order and only the latest can be reopened, so the
 * closed months always form a prefix; "first open month" is the month after
 * the latest CLOSED one. Fast path: two statements (lock, status).
 */
export async function assertFinancialDateOpen(
  m: EntityManager,
  tenantId: string,
  date: string,
  mode: PeriodLockMode = 'refuse',
  options: PeriodLockOptions = {},
): Promise<PeriodLockResult> {
  const period = periodOfDate(date);
  await acquire(m, tenantId, period, 'shared', options);

  if (!(await isClosed(m, tenantId, period))) {
    return { date, originalDate: null };
  }
  if (mode === 'refuse') {
    throw new AppError(ErrorCode.PERIOD_CLOSED, { publicContext: { period } });
  }

  // Shift. Lock the target month before trusting it: a close that committed
  // while we waited for the lock could have made it closed too, so re-read
  // until the month we hold a lock on is open.
  for (let attempt = 0; attempt < 12; attempt++) {
    const latest = await latestClosed(m, tenantId);
    const target = nextPeriod(latest ?? period);
    await acquire(m, tenantId, target, 'shared', options);
    if (!(await isClosed(m, tenantId, target))) {
      return { date: `${target}-01`, originalDate: date };
    }
  }
  throw new AppError(ErrorCode.PERIOD_CLOSING, {
    publicContext: { period, retryable: true },
  });
}
