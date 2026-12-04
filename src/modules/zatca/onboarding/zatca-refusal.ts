import { AppError, ErrorCode } from '../../../common/errors';
import type { WafeqResponse } from '../wafeq/wafeq-zatca.types';

/** A refusal the clinic can act on; `reason` is what the web client shows copy for. */
export function refuse(
  reason: string,
  message: string,
  code: ErrorCode = ErrorCode.UNPROCESSABLE_ENTITY,
): AppError {
  return new AppError(code, { message, publicContext: { reason } });
}

/**
 * What is stored and shown when the provider did not do what we asked: a short code, never its
 * message (which may quote what we sent).
 */
export function failureCode(response: WafeqResponse<unknown>): string {
  if (response.outcomeUnknown) return 'OUTCOME_UNKNOWN';
  if (response.status === 402) return 'PAYMENT_REQUIRED';
  const code = response.errorCode ?? '';
  return /^[A-Za-z_.-]{1,64}$/.test(code) ? code : `HTTP_${response.status}`;
}
