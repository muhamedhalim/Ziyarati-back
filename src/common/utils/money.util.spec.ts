import { fromCents, round2, toCents } from './money.util';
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
