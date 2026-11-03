import { CanActivate, ExecutionContext, Injectable, Logger } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { Request } from 'express';

import type { AuthenticatedUser } from '../../auth/interfaces/authenticated-user.interface';
import { AppError, ErrorCode } from '../../../common/errors';
import { REQUIRE_ANY_SCOPE_KEY, REQUIRE_SCOPES_KEY } from '../decorators/require-scopes.decorator';
import type { IntegrationScope } from '../integration-scopes.constants';
import { ApiLogService } from '../api-log.service';

/** At most one denial row per key + route per window, and a bounded memory of them. */
const DENIAL_LOG_WINDOW_MS = 60_000;
const DENIAL_LOG_MAX_ENTRIES = 1_000;
const API_KEY_PRINCIPAL = /^apikey:(.+)$/;

/**
 * Grants access only when the API-key principal's granted scopes
 * (`user.permissions` — populated by ApiKeyAuthGuard from `ApiKey.permissions`)
 * include EVERY scope required by `@RequireScopes(...)` on the route.
 *
 * Runs on external-integration routes only, after ApiKeyAuthGuard has already
 * populated `request.user` (via JwtAuthGuard's API-key delegation — see
 * jwt-auth.guard.ts) and ActiveTenantGuard has confirmed the tenant is usable.
 * There is no super-admin bypass here: a key is only ever as powerful as the
 * scopes explicitly granted to it, regardless of who issued it.
 *
 * A refusal is recorded in `api_logs` (403, against the key's tenant) by this
 * guard itself: `ApiLoggingInterceptor` runs AFTER the guards, so without this
 * the owner could never see why a partner's calls were being refused (BUG-14).
 * Same bounded, one-per-minute shape as ApiKeyAuthGuard's rejection rows, and
 * it can never change the response.
 */
@Injectable()
export class IntegrationScopeGuard implements CanActivate {
  private readonly logger = new Logger(IntegrationScopeGuard.name);
  private readonly lastDenialLoggedAt = new Map<string, number>();

  constructor(
    private readonly reflector: Reflector,
    private readonly apiLogs: ApiLogService,
  ) {}

  canActivate(context: ExecutionContext): boolean {
    const required = this.reflector.getAllAndOverride<IntegrationScope[]>(
      REQUIRE_SCOPES_KEY,
      [context.getHandler(), context.getClass()],
    );
    const anyOf = this.reflector.getAllAndOverride<IntegrationScope[]>(
      REQUIRE_ANY_SCOPE_KEY,
      [context.getHandler(), context.getClass()],
    );
    const noAll = !required || required.length === 0;
    const hasAny = !!anyOf && anyOf.length > 0;
    if (noAll && !hasAny) {
      return true;
    }

    const user: AuthenticatedUser | undefined = context
      .switchToHttp()
      .getRequest().user;
    if (!user) {
      throw new AppError(ErrorCode.UNAUTHORIZED);
    }

    const allOk = (required ?? []).every((scope) => user.permissions.includes(scope));
    const anyOk = !hasAny || (anyOf as IntegrationScope[]).some((scope) => user.permissions.includes(scope));
    if (!allOk || !anyOk) {
      this.observeDenial(context, user);
      throw new AppError(ErrorCode.FORBIDDEN, {
        message: 'This API key is missing a required scope for this endpoint',
      });
    }
    return true;
  }

  /** Log the 403 against the key's tenant. Never throws. */
  private observeDenial(context: ExecutionContext, user: AuthenticatedUser): void {
    try {
      const keyId = API_KEY_PRINCIPAL.exec(user.id)?.[1];
      if (!keyId || !user.tenantId) return;
      const req = context.switchToHttp().getRequest<Request>();
      const endpoint = ((req.route as { path?: string } | undefined)?.path || req.path)?.slice(0, 255);
      if (!this.shouldLogDenial(`${keyId}|${req.method}|${endpoint}`)) return;
      void this.apiLogs
        .record(user.tenantId, {
          endpoint,
          method: req.method,
          statusCode: 403,
          ipAddress: (req.ip ?? req.socket?.remoteAddress ?? undefined)?.slice(0, 45),
          apiKeyId: keyId,
        })
        .catch(() => undefined);
    } catch (err) {
      this.logger.warn(`Could not record scope denial: ${(err as Error)?.message}`);
    }
  }

  private shouldLogDenial(key: string): boolean {
    const now = Date.now();
    const last = this.lastDenialLoggedAt.get(key);
    if (last !== undefined && now - last < DENIAL_LOG_WINDOW_MS) return false;
    if (this.lastDenialLoggedAt.size >= DENIAL_LOG_MAX_ENTRIES) {
      for (const [k, at] of this.lastDenialLoggedAt) {
        if (now - at >= DENIAL_LOG_WINDOW_MS) this.lastDenialLoggedAt.delete(k);
      }
      if (this.lastDenialLoggedAt.size >= DENIAL_LOG_MAX_ENTRIES) this.lastDenialLoggedAt.clear();
    }
    this.lastDenialLoggedAt.set(key, now);
    return true;
  }
}
