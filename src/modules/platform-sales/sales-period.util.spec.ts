import { ErrorCode } from '../../common/errors';
import {
  currentSalesPeriod,
  isPastSalesPeriod,
  parseSalesPeriod,
  salesPeriodOf,
} from './sales-period.util';

describe('parseSalesPeriod', () => {
  it('computes Saudi month bounds [start, end), as UTC instants', () => {
    const p = parseSalesPeriod('2026-09');
    expect(p.periodMonth).toBe('2026-09-01');
    expect(p.start.toISOString()).toBe('2026-08-31T21:00:00.000Z');
    expect(p.end.toISOString()).toBe('2026-09-30T21:00:00.000Z');
    expect(p.daysInMonth).toBe(30);
  });

  it('rolls December into January of the next year', () => {
    const p = parseSalesPeriod('2026-12');
    expect(p.end.toISOString()).toBe('2026-12-31T21:00:00.000Z');
    expect(p.daysInMonth).toBe(31);
  });

  it.each([
    ['2024-02', 29],
    ['2025-02', 28],
    ['2100-02', 28], // century, not a leap year
    ['2000-02', 29], // divisible by 400
  ])('%s has %i days', (period, days) => {
    expect(parseSalesPeriod(period).daysInMonth).toBe(days);
  });

  it.each(['2026-9', '2026-13', '2026-00', '26-09', '2026-09-01', '', 'abc'])(
    'rejects %p',
    (bad) => {
      expect(() => parseSalesPeriod(bad)).toThrow(
        expect.objectContaining({ code: ErrorCode.VALIDATION_ERROR }),
      );
    },
  );
});

describe('salesPeriodOf / currentSalesPeriod', () => {
  it('reads the Saudi month, not the UTC or host one', () => {
    // 20:59 UTC on 30 Sep is 23:59 in Riyadh — still September.
    expect(salesPeriodOf(new Date('2026-09-30T20:59:00.000Z'))).toBe('2026-09');
    // 21:00 UTC is Riyadh midnight: October has begun.
    expect(salesPeriodOf(new Date('2026-09-30T21:00:00.000Z'))).toBe('2026-10');
  });

  it('currentSalesPeriod honours the injected clock', () => {
    expect(currentSalesPeriod(new Date('2026-02-14T10:00:00Z')).period).toBe(
      '2026-02',
    );
  });
});

describe('isPastSalesPeriod', () => {
  const now = new Date('2026-09-15T12:00:00Z');
  it('is true only for months that have fully ended', () => {
    expect(isPastSalesPeriod(parseSalesPeriod('2026-08'), now)).toBe(true);
    expect(isPastSalesPeriod(parseSalesPeriod('2025-12'), now)).toBe(true);
  });
  it('is false for the current and future months', () => {
    expect(isPastSalesPeriod(parseSalesPeriod('2026-09'), now)).toBe(false);
    expect(isPastSalesPeriod(parseSalesPeriod('2026-10'), now)).toBe(false);
  });
  it('flips at the exact instant the month rolls over', () => {
    const p = parseSalesPeriod('2026-09');
    expect(isPastSalesPeriod(p, new Date('2026-09-30T20:59:59.999Z'))).toBe(
      false,
    );
    expect(isPastSalesPeriod(p, new Date('2026-09-30T21:00:00.000Z'))).toBe(
      true,
    );
  });
});
