import { createHmac, timingSafeEqual } from 'node:crypto';

/**
 * Standard Webhooks signature check (spec 021, plan §D.5 flow 4): HMAC-SHA256 over
 * `{id}.{timestamp}.{raw body}`, base64, offered as space-separated `v1,<signature>` entries.
 * That Wafeq's `whsec_` secret is the base64 form the standard describes is not yet verified
 * against a real delivery.
 */
export const WEBHOOK_TOLERANCE_SECONDS = 5 * 60;
const SECRET_PREFIX = 'whsec_';

export interface WebhookHeaders {
  id?: string;
  timestamp?: string;
  signature?: string;
}

export type SignatureFailure =
  | 'MISSING_HEADERS'
  | 'STALE_TIMESTAMP'
  | 'BAD_SIGNATURE';

export function secretBytes(secret: string): Buffer {
  return secret.startsWith(SECRET_PREFIX)
    ? Buffer.from(secret.slice(SECRET_PREFIX.length), 'base64')
    : Buffer.from(secret, 'utf8');
}

export function signWebhook(
  secret: string,
  id: string,
  timestamp: string,
  body: Buffer,
): string {
  return createHmac('sha256', secretBytes(secret))
    .update(`${id}.${timestamp}.`)
    .update(body)
    .digest('base64');
}

/** Undefined when one of the secrets (current, or the one being rotated out) signed it. */
export function checkSignature(
  secrets: readonly string[],
  headers: WebhookHeaders,
  body: Buffer,
  nowMs: number = Date.now(),
): SignatureFailure | undefined {
  const { id, timestamp, signature } = headers;
  if (!id || id.length > 200 || !timestamp || !signature) {
    return 'MISSING_HEADERS';
  }
  const at = Number(timestamp);
  if (
    !/^\d{1,12}$/.test(timestamp) ||
    Math.abs(nowMs / 1000 - at) > WEBHOOK_TOLERANCE_SECONDS
  ) {
    return 'STALE_TIMESTAMP';
  }
  const offered = signature
    .split(' ')
    .slice(0, 10)
    .filter((part) => part.startsWith('v1,'))
    .map((part) => Buffer.from(part.slice(3), 'utf8'));
  for (const secret of secrets) {
    if (secretBytes(secret).length === 0) continue;
    const expected = Buffer.from(
      signWebhook(secret, id, timestamp, body),
      'utf8',
    );
    const matched = offered.some(
      (candidate) =>
        candidate.length === expected.length &&
        timingSafeEqual(candidate, expected),
    );
    if (matched) return undefined;
  }
  return 'BAD_SIGNATURE';
}
