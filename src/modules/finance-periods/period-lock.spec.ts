import type { EntityManager } from 'typeorm';

import { AppError, ErrorCode } from '../../common/errors';
import {
  assertFinancialDateOpen,
  lockPeriodExclusive,
  nextPeriod,
  periodOfDate,
} from './period-lock';

/** A scripted manager: each call to `query` answers from the matching handler. */
function manager(opts: {
  lock?: boolean | boolean[];
  closed?: string[];
  latestClosed?: () => string | null;
}) {
  const locks = Array.isArray(opts.lock) ? [...opts.lock] : null;
  const calls: Array<{ sql: string; params: unknown[] }> = [];
  const query = jest.fn(async (sql: string, params: unknown[] = []) => {
    calls.push({ sql, params });
    if (/pg_try_advisory_xact_lock/.test(sql)) {
      const v = locks
        ? locks.length
          ? locks.shift()!
          : true
        : (opts.lock ?? true);
      return [{ locked: v }];
    }
    if (/MAX\("period"\)/.test(sql)) {
      return [{ period: opts.latestClosed ? opts.latestClosed() : null }];
    }
    if (/FROM "financial_periods"/.test(sql)) {
      return (opts.closed ?? []).includes(params[1] as string)
        ? [{ '?column?': 1 }]
        : [];
    }
    throw new Error(`unexpected sql: ${sql}`);
  });
  return { m: { query } as unknown as EntityManager, calls, query };
}

const codeOf = async (p: Promise<unknown>): Promise<ErrorCode | undefined> => {
  try {
    await p;
  } catch (e) {
    return e instanceof AppError ? e.code : undefined;
  }
  return undefined;
};

describe('period helpers', () => {
  it('derives the period and the next period', () => {
    expect(periodOfDate('2026-11-18')).toBe('2026-11');
    expect(nextPeriod('2026-11')).toBe('2026-12');
    expect(nextPeriod('2026-12')).toBe('2027-01');
  });
  it('rejects malformed input', () => {
    expect(() => periodOfDate('2026-13-01')).toThrow(RangeError);
    expect(() => periodOfDate('18-11-2026')).toThrow(RangeError);
    expect(() => nextPeriod('2026-1')).toThrow(RangeError);
  });
});

describe('assertFinancialDateOpen', () => {
  it('passes a date in an open month with two statements (lock, status)', async () => {
    const { m, query } = manager({ closed: [] });
    await expect(
      assertFinancialDateOpen(m, 't1', '2026-11-18'),
    ).resolves.toEqual({ date: '2026-11-18', originalDate: null });
    expect(query).toHaveBeenCalledTimes(2);
    expect(query.mock.calls[0][0]).toMatch(/pg_try_advisory_xact_lock_shared/);
  });

  it('takes the lock BEFORE reading the status (a snapshot taken before the lock could predate a committed close)', async () => {
    const { m, calls } = manager({ closed: [] });
    await assertFinancialDateOpen(m, 't1', '2026-11-18');
    expect(calls[0].sql).toMatch(/advisory/);
    expect(calls[1].sql).toMatch(/FROM "financial_periods"/);
  });

  it('refuses a date in a closed month with 409 PERIOD_CLOSED', async () => {
    const { m } = manager({ closed: ['2026-10'] });
    expect(await codeOf(assertFinancialDateOpen(m, 't1', '2026-10-31'))).toBe(
      ErrorCode.PERIOD_CLOSED,
    );
  });

  it('shift moves a closed date to the first day of the first open month and keeps the original', async () => {
    const { m } = manager({
      closed: ['2026-09', '2026-10'],
      latestClosed: () => '2026-10',
    });
    await expect(
      assertFinancialDateOpen(m, 't1', '2026-09-15', 'shift'),
    ).resolves.toEqual({ date: '2026-11-01', originalDate: '2026-09-15' });
  });

  it('shift re-reads when the target month got closed while waiting for its lock', async () => {
    const closed = new Set(['2026-10']);
    const locked: string[] = [];
    const m = {
      query: jest.fn(async (sql: string, params: unknown[] = []) => {
        if (/pg_try_advisory/.test(sql)) {
          const period = params[1] as string;
          locked.push(period);
          // A close of November commits while we wait for its lock.
          if (period === '2026-11') closed.add('2026-11');
          return [{ locked: true }];
        }
        if (/MAX\("period"\)/.test(sql)) {
          return [{ period: [...closed].sort().pop() ?? null }];
        }
        return closed.has(params[1] as string) ? [{}] : [];
      }),
    } as unknown as EntityManager;
    await expect(
      assertFinancialDateOpen(m, 't1', '2026-10-05', 'shift'),
    ).resolves.toEqual({ date: '2026-12-01', originalDate: '2026-10-05' });
    expect(locked).toEqual(['2026-10', '2026-11', '2026-12']);
  });

  it('answers a retryable 409 PERIOD_CLOSING when a close holds the lock past the wait', async () => {
    const { m, query } = manager({ lock: false });
    const err = await assertFinancialDateOpen(m, 't1', '2026-11-18', 'refuse', {
      waitMs: 30,
      pollMs: 5,
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AppError);
    expect((err as AppError).code).toBe(ErrorCode.PERIOD_CLOSING);
    expect((err as AppError).statusCode).toBe(409);
    expect(query.mock.calls.length).toBeGreaterThan(1);
  });

  it('succeeds when the lock frees up within the wait', async () => {
    const { m } = manager({ lock: [false, false, true], closed: [] });
    await expect(
      assertFinancialDateOpen(m, 't1', '2026-11-18', 'refuse', {
        waitMs: 1000,
        pollMs: 1,
      }),
    ).resolves.toEqual({ date: '2026-11-18', originalDate: null });
  });

  it('does not use SET LOCAL lock_timeout (it would leak onto the caller)', async () => {
    const { m, calls } = manager({ closed: [] });
    await assertFinancialDateOpen(m, 't1', '2026-11-18');
    expect(calls.some((c) => /lock_timeout/i.test(c.sql))).toBe(false);
  });

  it('scopes the lock key by tenant', async () => {
    const { m, calls } = manager({ closed: [] });
    await assertFinancialDateOpen(m, 'tenant-A', '2026-11-18');
    expect(calls[0].params[0]).toBe('finance:period:tenant-A');
    expect(calls[0].params[1]).toBe('2026-11');
  });
});

describe('lockPeriodExclusive', () => {
  it('takes the exclusive variant of the same lock', async () => {
    const { m, query } = manager({});
    await lockPeriodExclusive(m, 't1', '2026-10');
    expect(query.mock.calls[0][0]).toMatch(/pg_try_advisory_xact_lock\(/);
  });
});
