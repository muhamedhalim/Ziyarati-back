import {
  allocateLargestRemainder,
  fromCents,
  prorateMonthly,
  round2,
  roundHalfUpCents,
  toCents,
} from './money.util';
import * as paymentsConstants from '../../modules/payments/payments.constants';
import * as analyticsConstants from '../../modules/analytics/analytics.constants';
import * as reconciliationMath from '../../modules/payments/reconciliation/reconciliation-math';

/**
 * CQ-03: these are the exact expressions that were copy-pasted in 15 places
 * (`Math.round(Number(v) * 100)` and `Math.round(Number(n) * 100) / 100`).
 * The table pins their behaviour, including the float edge cases, so a change
 * to the shared helper is a visible failure and never a silent money shift.
 */
describe('money.util', () => {
  describe('toCents', () => {
    it.each<[number | string, number]>([
      [0, 0],
      ['0.00', 0],
      [12.3, 1230],
      ['12.30', 1230],
      ['12.3', 1230],
      [0.1 + 0.2, 30], // 0.30000000000000004 -> no float drift
      [1.005, 100], // binary 1.00499999999999989...: rounds DOWN, as it always did
      [19.99, 1999],
      [-5.5, -550],
      ['1234567890.12', 123456789012],
    ])('toCents(%p) = %p', (input, expected) => {
      expect(toCents(input)).toBe(expected);
    });

    it('non-numeric input is NaN (callers validate before converting)', () => {
      expect(toCents('abc')).toBeNaN();
      expect(toCents(undefined as unknown as number)).toBeNaN();
    });
  });

  describe('fromCents', () => {
    it.each([
      [0, 0],
      [1230, 12.3],
      [1, 0.01],
      [-550, -5.5],
    ])('fromCents(%p) = %p', (c, expected) => {
      expect(fromCents(c)).toBe(expected);
    });

    it('round-trips every 2-dp value from 0.00 to 100.00', () => {
      for (let c = 0; c <= 10_000; c++) {
        expect(toCents(fromCents(c))).toBe(c);
      }
    });
  });

  describe('round2', () => {
    it.each<[number, number]>([
      [0, 0],
      [1.234, 1.23],
      [1.235, 1.24],
      [0.1 + 0.2, 0.3],
      [10.005, 10.01],
      [-1.236, -1.24],
      [1234567.891, 1234567.89],
    ])('round2(%p) = %p', (input, expected) => {
      expect(round2(input)).toBe(expected);
    });

    it('accepts numeric strings (pg numeric columns arrive as strings)', () => {
      expect(round2('3.14159' as unknown as number)).toBe(3.14);
    });
  });

  it('every legacy import path still resolves to the ONE implementation', () => {
    expect(paymentsConstants.round2).toBe(round2);
    expect(analyticsConstants.round2).toBe(round2);
    expect(reconciliationMath.toCents).toBe(toCents);
  });
});

describe('roundHalfUpCents (spec 018)', () => {
  it('rounds half away from zero', () => {
    expect(roundHalfUpCents(100.5)).toBe(101);
    expect(roundHalfUpCents(-100.5)).toBe(-101);
    expect(roundHalfUpCents(100.4)).toBe(100);
  });
  it('absorbs binary float noise', () => {
    expect(roundHalfUpCents(1.005 * 100)).toBe(101);
  });
  it('rejects non-finite input', () => {
    expect(() => roundHalfUpCents(Number.NaN)).toThrow(RangeError);
    expect(() => roundHalfUpCents(Infinity)).toThrow(RangeError);
  });
});

describe('allocateLargestRemainder (spec 018, FR-085)', () => {
  it('splits 900 at 50/30/20 exactly (spec US2 AC2)', () => {
    expect(allocateLargestRemainder(90000, [50, 30, 20])).toEqual([
      45000, 27000, 18000,
    ]);
  });
  it('gives 100 across three equal parts 34/33/33 (remainder to the first tie)', () => {
    expect(allocateLargestRemainder(100, [1, 1, 1])).toEqual([34, 33, 33]);
  });
  it('puts the whole remainder on the largest share', () => {
    // floors 30/30/40 = 100, remainder 1 -> the largest weight (index 2)
    expect(allocateLargestRemainder(101, [3, 3, 4])).toEqual([30, 30, 41]);
  });
  it('always sums to the total', () => {
    for (const total of [1, 7, 99, 100, 12345, 999999]) {
      const parts = allocateLargestRemainder(total, [17, 5, 5, 33, 40]);
      expect(parts.reduce((a, b) => a + b, 0)).toBe(total);
    }
  });
  it('puts everything on the first part when all weights are zero', () => {
    expect(allocateLargestRemainder(500, [0, 0, 0])).toEqual([500, 0, 0]);
  });
  it('allocates a zero total', () => {
    expect(allocateLargestRemainder(0, [1, 2])).toEqual([0, 0]);
  });
  it('is exact for 14-digit amounts', () => {
    const total = 99_999_999_999_999;
    const parts = allocateLargestRemainder(total, [1, 1, 1]);
    expect(parts.reduce((a, b) => a + b, 0)).toBe(total);
  });
  it('rejects negative or fractional inputs and empty weights', () => {
    expect(() => allocateLargestRemainder(-1, [1])).toThrow(RangeError);
    expect(() => allocateLargestRemainder(1.5, [1])).toThrow(RangeError);
    expect(() => allocateLargestRemainder(10, [-1, 2])).toThrow(RangeError);
    expect(() => allocateLargestRemainder(10, [0.5, 2])).toThrow(RangeError);
    expect(() => allocateLargestRemainder(10, [])).toThrow(RangeError);
  });
});

describe('prorateMonthly (spec 018, OD-15)', () => {
  it('prorates 1,000 over 15 of 30 days to 500 (spec US3 AC10)', () => {
    expect(prorateMonthly(100000, 15, 30)).toBe(50000);
    expect(prorateMonthly(300000, 15, 30)).toBe(150000);
  });
  it('returns the full amount for a whole month, and 0 for no days', () => {
    expect(prorateMonthly(12345, 30, 30)).toBe(12345);
    expect(prorateMonthly(12345, 0, 30)).toBe(0);
  });
  it('rounds half up', () => {
    expect(prorateMonthly(1, 15, 30)).toBe(1); // 0.5 -> 1
    expect(prorateMonthly(100, 1, 31)).toBe(3); // 3.2258 -> 3
  });
  it('handles February and a leap-year February', () => {
    expect(prorateMonthly(2800, 14, 28)).toBe(1400);
    expect(prorateMonthly(2900, 29, 29)).toBe(2900);
  });
  it('rejects bad inputs', () => {
    expect(() => prorateMonthly(-1, 1, 30)).toThrow(RangeError);
    expect(() => prorateMonthly(100, -1, 30)).toThrow(RangeError);
    expect(() => prorateMonthly(100, 31, 30)).toThrow(RangeError);
    expect(() => prorateMonthly(100, 1, 27)).toThrow(RangeError);
    expect(() => prorateMonthly(100, 1, 32)).toThrow(RangeError);
    expect(() => prorateMonthly(1.5, 1, 30)).toThrow(RangeError);
  });
});
