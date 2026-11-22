import { AppError, ErrorCode } from '../../common/errors';
import {
  assertSameCurrency,
  assertSupportedCurrency,
  isSupportedFinanceCurrency,
} from './finance-currency';

const codeOf = (fn: () => unknown): ErrorCode | undefined => {
  try {
    fn();
  } catch (e) {
    return e instanceof AppError ? e.code : undefined;
  }
  return undefined;
};

describe('finance-currency', () => {
  it.each(['SAR', 'AED', 'QAR', 'EGP', 'USD', 'EUR', 'GBP'])(
    'accepts %s',
    (c) => {
      expect(assertSupportedCurrency(c)).toBe(c);
      expect(isSupportedFinanceCurrency(c)).toBe(true);
    },
  );

  it('normalises case and whitespace', () => {
    expect(assertSupportedCurrency(' sar ')).toBe('SAR');
  });

  it.each(['KWD', 'BHD', 'OMR', 'JOD', '', 'XYZ'])(
    'refuses %p with 422 UNSUPPORTED_CURRENCY',
    (c) => {
      expect(codeOf(() => assertSupportedCurrency(c))).toBe(
        ErrorCode.UNSUPPORTED_CURRENCY,
      );
      expect(isSupportedFinanceCurrency(c)).toBe(false);
    },
  );

  it('refuses null and undefined', () => {
    expect(codeOf(() => assertSupportedCurrency(null))).toBe(
      ErrorCode.UNSUPPORTED_CURRENCY,
    );
    expect(codeOf(() => assertSupportedCurrency(undefined))).toBe(
      ErrorCode.UNSUPPORTED_CURRENCY,
    );
  });

  it('accepts the same currency and refuses a mismatch with CURRENCY_MISMATCH', () => {
    expect(() => assertSameCurrency('SAR', 'sar')).not.toThrow();
    expect(codeOf(() => assertSameCurrency('SAR', 'AED'))).toBe(
      ErrorCode.CURRENCY_MISMATCH,
    );
  });
});
