import { AppError, ErrorCode } from '../errors';

/** Max length: the narrowest column that stores it (messages.client_key) is 128. */
export const IDEMPOTENCY_KEY_MAX = 128;

/**
 * Reads an optional client `Idempotency-Key` header value. Absent => undefined
 * (the endpoint keeps its previous behaviour). Present => 1..128 printable ASCII
 * characters without whitespace, otherwise 400. The key is ALWAYS namespaced
 * with the tenant by the caller before it reaches a unique index.
 */
export function parseIdempotencyKey(
  raw: string | string[] | undefined,
): string | undefined {
  if (raw === undefined) return undefined;
  const value = Array.isArray(raw) ? raw[0] : raw;
  const key = value?.trim();
  if (!key) return undefined;
  if (key.length > IDEMPOTENCY_KEY_MAX || !/^[\x21-\x7e]+$/.test(key)) {
    throw new AppError(ErrorCode.BAD_REQUEST, {
      message: `Idempotency-Key must be 1-${IDEMPOTENCY_KEY_MAX} printable ASCII characters without spaces`,
    });
  }
  return key;
}

/** A write that changes money or financial state MUST be retry-safe: the client names the attempt. */
export function requireIdempotencyKey(
  raw: string | string[] | undefined,
): string {
  const key = parseIdempotencyKey(raw);
  if (!key) {
    throw new AppError(ErrorCode.BAD_REQUEST, {
      message: 'The Idempotency-Key header is required',
    });
  }
  return key;
}
