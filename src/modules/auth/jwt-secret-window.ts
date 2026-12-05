import { createHmac, timingSafeEqual } from 'crypto';
import type { ConfigService } from '@nestjs/config';

/**
 * Zero-logout rotation of the JWT signing secrets (audit F-11 / R1-5).
 *
 * Tokens are always SIGNED with the current secret. While `<NAME>_PREVIOUS` is set, tokens signed
 * with the previous value are still ACCEPTED, so rotating a secret does not sign every user out
 * at once. The rotation procedure (infra/runbooks/secret-rotation.md):
 *   1. set `<NAME>_PREVIOUS` = the old value and `<NAME>` = the new value, deploy;
 *   2. wait one token lifetime (access: 15 min, refresh: the refresh TTL);
 *   3. unset `<NAME>_PREVIOUS`, deploy.
 * A leaked secret is NOT made safe by this window; rotate it and leave the previous value unset
 * so the leaked one stops working immediately (forced sign-out of everyone).
 */
export type RotatableJwtSecret =
  | 'JWT_ACCESS_SECRET'
  | 'JWT_REFRESH_SECRET'
  // Spec 022: patient session secrets rotate the same way (`<NAME>_PREVIOUS`).
  | 'PATIENT_JWT_ACCESS_SECRET'
  | 'PATIENT_JWT_REFRESH_SECRET';

/** `[current, previous?]`. The current secret is required; the previous one is optional. */
export function secretWindow(
  config: Pick<ConfigService, 'get' | 'getOrThrow'>,
  name: RotatableJwtSecret,
): string[] {
  const current = config.getOrThrow<string>(name);
  // `get?.` tolerates the minimal ConfigService stand-ins used by older unit tests.
  const previous = config.get?.<string>(`${name}_PREVIOUS`);
  return previous && previous !== current ? [current, previous] : [current];
}

function b64url(buf: Buffer): string {
  return buf.toString('base64url');
}

/** True when `token` carries a valid HS256 signature made with `secret` (signature only: no claims). */
export function hasHs256Signature(token: string, secret: string): boolean {
  const parts = token.split('.');
  if (parts.length !== 3) return false;
  const expected = b64url(
    createHmac('sha256', secret).update(`${parts[0]}.${parts[1]}`).digest(),
  );
  const a = Buffer.from(parts[2]);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

/**
 * The secret passport-jwt should verify `token` with: the first one whose signature matches,
 * else the current one (so the normal rejection path, with the normal error, still runs).
 */
export function pickSecretForToken(token: string, secrets: string[]): string {
  return secrets.find((s) => hasHs256Signature(token, s)) ?? secrets[0];
}

/** Runs `verify` with each secret in turn; the first success wins, the last failure is rethrown. */
export async function verifyWithWindow<T>(
  secrets: string[],
  verify: (secret: string) => Promise<T>,
): Promise<T> {
  let lastError: unknown;
  for (const secret of secrets) {
    try {
      return await verify(secret);
    } catch (err) {
      lastError = err;
    }
  }
  throw lastError;
}
