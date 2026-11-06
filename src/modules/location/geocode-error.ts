import { AppError, ErrorCode } from '../../common/errors';
import { GeocodeFailureKind } from './geocoder.types';

const MESSAGES: Record<GeocodeFailureKind, string> = {
  not_configured: 'Address lookup is not configured',
  invalid_credentials:
    'Address lookup credentials were rejected by the provider',
  rate_limited: 'Too many address lookups, try again in a moment',
  timeout: 'The address lookup timed out',
  unavailable: 'The address lookup is temporarily unavailable',
};

/**
 * The one way a geocode failure leaves this module. `publicContext.geocode.kind`
 * is all a client learns - never the provider, its URL (the API key rides in
 * the query string) or its raw error text.
 */
export function geocodeError(
  kind: GeocodeFailureKind,
  cause?: unknown,
): AppError {
  return new AppError(
    kind === 'rate_limited'
      ? ErrorCode.RATE_LIMITED
      : ErrorCode.SERVICE_UNAVAILABLE,
    {
      message: MESSAGES[kind],
      publicContext: { geocode: { kind } },
      // Only the error NAME/code of the cause is kept: undici error messages can
      // embed the request URL, which contains the key.
      internalContext: cause
        ? {
            causeName: (cause as { name?: string }).name,
            causeCode: (cause as { code?: string }).code,
          }
        : undefined,
    },
  );
}
