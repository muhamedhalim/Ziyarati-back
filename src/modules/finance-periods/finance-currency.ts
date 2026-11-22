import { AppError, ErrorCode } from '../../common/errors';
import { SUPPORTED_PAYMENT_CURRENCIES } from '../payments/payments.constants';

/**
 * Currency rules for every financial write (spec 018, R19a / FIN-X6).
 *
 * Leaf file: plain functions, no Nest module, no other finance import. Only the
 * 2-decimal currencies in `SUPPORTED_PAYMENT_CURRENCIES` are accepted, because
 * money is stored as `decimal(14,2)` and integer cents. The clinic currency
 * setting itself is free text and is only ever READ here, never rewritten.
 */

const SUPPORTED: ReadonlySet<string> = new Set(SUPPORTED_PAYMENT_CURRENCIES);

const normalise = (code: string | null | undefined): string =>
  (code ?? '').trim().toUpperCase();

export const isSupportedFinanceCurrency = (
  code: string | null | undefined,
): boolean => SUPPORTED.has(normalise(code));

/**
 * Returns the upper-cased currency, or throws 422 `UNSUPPORTED_CURRENCY`.
 * Nothing is rounded or coerced: an unsupported value is refused outright.
 */
export function assertSupportedCurrency(
  code: string | null | undefined,
): string {
  const normalised = normalise(code);
  if (!SUPPORTED.has(normalised)) {
    throw new AppError(ErrorCode.UNSUPPORTED_CURRENCY, {
      publicContext: { supported: [...SUPPORTED_PAYMENT_CURRENCIES] },
    });
  }
  return normalised;
}

/** Throws 422 `CURRENCY_MISMATCH` when two linked rows use different currencies. */
export function assertSameCurrency(
  a: string | null | undefined,
  b: string | null | undefined,
): void {
  if (normalise(a) !== normalise(b)) {
    throw new AppError(ErrorCode.CURRENCY_MISMATCH);
  }
}
