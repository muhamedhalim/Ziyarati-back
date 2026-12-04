export type WafeqConfigErrorCode =
  | 'DISABLED'
  | 'NOT_CONFIGURED'
  | 'ENVIRONMENT_NOT_ALLOWED'
  | 'KEY_ENVIRONMENT_MISMATCH'
  | 'INVALID_REQUEST';

/**
 * The request was NOT sent: configuration or the request itself forbids it. Distinct from every
 * `WafeqResponse`, so a caller can never mistake "we refused" for "the provider answered".
 * The message names variables and rules only, never a value.
 */
export class WafeqConfigError extends Error {
  constructor(
    readonly code: WafeqConfigErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'WafeqConfigError';
  }
}
