import { hasHs256Signature } from '../../modules/auth/jwt-secret-window';

/**
 * SIA-07: the subject of a signed, unexpired ACCESS token, or `undefined`.
 *
 * Used only to choose a throttle bucket for upload routes (which reach the API from Vercel's
 * egress addresses, not through the edge-token proxy). It is NOT authentication: a token that
 * passes here can still be refused by `JwtAuthGuard` (logged-out session, disabled user). What it
 * guarantees is that the bucket key cannot be chosen by a caller who does not hold a token signed
 * with our secret, so rotating junk tokens cannot buy fresh buckets: anything unverifiable falls
 * back to the ordinary per-address bucket.
 */
export function signedInSubject(
  token: string | undefined,
  secrets: string[],
  nowSeconds = Math.floor(Date.now() / 1000),
): string | undefined {
  if (!token || token.length > 4096 || secrets.length === 0) return undefined;
  if (!secrets.some((s) => hasHs256Signature(token, s))) return undefined;
  try {
    const [headerPart, payloadPart] = token.split('.');
    const header = JSON.parse(
      Buffer.from(headerPart, 'base64url').toString('utf8'),
    ) as { alg?: unknown };
    if (header.alg !== 'HS256') return undefined;
    const payload = JSON.parse(
      Buffer.from(payloadPart, 'base64url').toString('utf8'),
    ) as { sub?: unknown; type?: unknown; exp?: unknown };
    if (payload.type !== 'access') return undefined;
    if (typeof payload.exp !== 'number' || payload.exp <= nowSeconds)
      return undefined;
    if (typeof payload.sub !== 'string' || payload.sub.length === 0)
      return undefined;
    return payload.sub;
  } catch {
    return undefined;
  }
}
