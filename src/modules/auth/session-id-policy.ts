import type { ConfigService } from '@nestjs/config';

/**
 * SIA-01: every access token minted today carries `sid` (its refresh family,
 * `AuthService.issueTokens`). A token WITHOUT `sid` can no longer come from the
 * server: the last ones expired with their 15-minute TTL long ago. The only
 * remaining source is someone holding the signing secret, so such a token is
 * refused instead of skipping the session (logout) check.
 *
 * `AUTH_ALLOW_SESSIONLESS_ACCESS_TOKENS=true` exists only for the legacy e2e
 * fixtures that mint `{ sub, tenantId, type }` directly. It is refused by the
 * env schema in production and ignored here whenever NODE_ENV is production,
 * so it can never weaken a deployed environment.
 */
export function sessionlessAccessTokensAllowed(
  config: Pick<ConfigService, 'get'> | undefined,
): boolean {
  if (!config) return false;
  if (config.get<string>('NODE_ENV') === 'production') return false;
  return config.get<string>('AUTH_ALLOW_SESSIONLESS_ACCESS_TOKENS') === 'true';
}
