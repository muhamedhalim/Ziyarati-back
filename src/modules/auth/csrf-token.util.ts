import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

/**
 * Session-bound CSRF tokens (T-203 / F-17).
 *
 * The plain double-submit token is just random bytes, so a sibling host on the parent domain can
 * set its own `csrf_token` cookie and send the same value in the header: the equality check
 * passes. A BOUND token carries a MAC over the session id, `<nonce>.<hmac(sid, nonce)>`, so a
 * value the server did not issue for THIS session cannot validate, however it was planted.
 *
 * The session id is the access token's `sid` (the refresh family), which survives refresh
 * rotation, so a token stays valid for the whole session and dies with it.
 */
const NONCE_BYTES = 24; // 32 base64url chars
const BOUND_SHAPE = /^[A-Za-z0-9_-]{32}\.[A-Za-z0-9_-]{43}$/;

function mac(secret: string, sid: string, nonce: string): string {
  return createHmac('sha256', secret)
    .update(`${sid}.${nonce}`)
    .digest('base64url');
}

export function issueBoundCsrfToken(secret: string, sid: string): string {
  const nonce = randomBytes(NONCE_BYTES).toString('base64url');
  return `${nonce}.${mac(secret, sid, nonce)}`;
}

/** True for the `<nonce>.<mac>` shape (says nothing about validity). */
export function isBoundCsrfToken(token: string): boolean {
  return BOUND_SHAPE.test(token);
}

export function verifyBoundCsrfToken(
  secret: string,
  token: string,
  sid: string,
): boolean {
  if (!isBoundCsrfToken(token)) return false;
  const [nonce, given] = token.split('.');
  const expected = mac(secret, sid, nonce);
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

/**
 * Reads the `sid` claim from a JWT WITHOUT verifying it. Only ever used to pick the key the bound
 * token is checked against: a forged `sid` can only make the check fail, because the attacker
 * cannot compute the MAC. (Authenticated routes use the sid from the VERIFIED token instead.)
 */
export function unverifiedSid(jwt: string | undefined): string | undefined {
  if (!jwt) return undefined;
  const part = jwt.split('.')[1];
  if (!part) return undefined;
  try {
    const claims = JSON.parse(
      Buffer.from(part, 'base64url').toString('utf8'),
    ) as { sid?: unknown };
    return typeof claims.sid === 'string' && claims.sid.length > 0
      ? claims.sid
      : undefined;
  } catch {
    return undefined;
  }
}
