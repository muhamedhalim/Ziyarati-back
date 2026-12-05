import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Injectable,
  Optional,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Reflector } from '@nestjs/core';
import type { Request } from 'express';
import { CookieService } from '../cookie.service';
import { secretWindow } from '../jwt-secret-window';
import { IS_SKIP_CSRF_KEY } from '../decorators/skip-csrf.decorator';
import {
  IS_PATIENT_ROUTE_KEY,
  IS_PATIENT_SESSION_ROUTE_KEY,
} from '../decorators/patient-route.decorator';
import { constantTimeEqual } from '../../../common/utils/constant-time.util';
import {
  isBoundCsrfToken,
  unverifiedSid,
  verifyBoundCsrfToken,
} from '../csrf-token.util';

/**
 * Double-submit-cookie CSRF guard for cookie-based auth.
 *
 * CSRF risk only exists when the browser AUTO-ATTACHES the auth cookie, so this
 * guard enforces a token check *only* on:
 *   - state-changing methods (not GET/HEAD/OPTIONS), AND
 *   - requests that actually carry the `access_token` cookie.
 *
 * This naturally exempts:
 *   - safe/idempotent reads,
 *   - unauthenticated calls (login, register, password reset, provider
 *     webhooks) — they have no auth cookie, hence no CSRF surface,
 *   - header-bearer clients (Swagger/dev) — no cookie, so no check.
 *
 * The check itself: the SPA-readable `csrf_token` cookie must equal the
 * `X-CSRF-Token` request header. An attacker's cross-site request cannot read
 * the victim's cookie to forge the header (same-origin policy), so it fails.
 *
 * Cookie SCOPING nuance: `access_token` is scoped to `/api/v1` and
 * `refresh_token` to `/api/v1/auth`, so the browser still attaches them to
 * `/api/v1/auth/*` requests — including login/register — whenever a stale
 * cookie from a previous/expired session happens to still be present. Those
 * genesis endpoints never read the incoming cookie to authorize anything (they
 * only issue brand-new credentials for whatever the request body proves), so
 * that stale cookie is not a real CSRF signal there. `@SkipCsrf()` opts a
 * handler out of this check for exactly that reason — see its docstring.
 */
@Injectable()
export class CsrfGuard implements CanActivate {
  private static readonly SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

  constructor(
    private readonly reflector: Reflector,
    @Optional() private readonly config?: ConfigService,
  ) {}

  canActivate(context: ExecutionContext): boolean {
    const req = context.switchToHttp().getRequest<Request>();

    if (CsrfGuard.SAFE_METHODS.has(req.method)) return true;

    const skipCsrf = this.reflector.getAllAndOverride<boolean>(
      IS_SKIP_CSRF_KEY,
      [context.getHandler(), context.getClass()],
    );
    if (skipCsrf) return true;

    const cookies = (req.cookies ?? {}) as Record<string, string | undefined>;

    // Spec 022: on a patient route only the patient cookies authorize anything, so only they
    // carry a CSRF surface there (a staff cookie on the same request authorizes nothing).
    const targets = [context.getHandler(), context.getClass()];
    if (
      this.reflector.getAllAndOverride<boolean>(
        IS_PATIENT_ROUTE_KEY,
        targets,
      ) ||
      this.reflector.getAllAndOverride<boolean>(
        IS_PATIENT_SESSION_ROUTE_KEY,
        targets,
      )
    ) {
      return this.patientCsrfHolds(req, cookies);
    }

    // No auth cookie → not a cookie-authenticated request → no CSRF surface.
    const hasAuthCookie =
      cookies[CookieService.ACCESS_COOKIE] ||
      cookies[CookieService.REFRESH_COOKIE];

    if (!hasAuthCookie) {
      return true;
    }

    const cookieToken = cookies[CookieService.CSRF_COOKIE];
    const headerToken = req.headers['x-csrf-token'];
    const headerValue = Array.isArray(headerToken)
      ? headerToken[0]
      : headerToken;

    if (
      cookieToken &&
      headerValue &&
      constantTimeEqual(cookieToken, headerValue)
    ) {
      return this.sessionBindingHolds(req, cookies, cookieToken);
    }

    throw new ForbiddenException('CSRF token missing or invalid');
  }

  /**
   * Spec 022 — patient double-submit check. Applies when a patient session cookie (`zb_pat` or
   * `zb_pat_rt`) is present; `X-CSRF-Token` must equal `zb_pat_csrf`, and that token must be bound
   * (HMAC) to the patient session id under the patient access secret window. The session id is
   * the verified one (`request.patient.sid`) or, on the refresh route, the one named by the
   * refresh cookie. Binding is mandatory: there is no legacy unbound patient token.
   */
  private patientCsrfHolds(
    req: Request,
    cookies: Record<string, string | undefined>,
  ): boolean {
    if (!cookies.zb_pat && !cookies.zb_pat_rt) return true;
    const cookieToken = cookies.zb_pat_csrf;
    const headerToken = req.headers['x-csrf-token'];
    const headerValue = Array.isArray(headerToken)
      ? headerToken[0]
      : headerToken;
    if (
      !this.config ||
      !cookieToken ||
      !headerValue ||
      !constantTimeEqual(cookieToken, headerValue)
    ) {
      throw new ForbiddenException('CSRF token missing or invalid');
    }
    const sid =
      (req as Request & { patient?: { sid?: string } }).patient?.sid ??
      unverifiedSid(cookies.zb_pat) ??
      /^([0-9a-f-]{36})\./.exec(cookies.zb_pat_rt ?? '')?.[1];
    const secrets = this.config.get<string>('PATIENT_JWT_ACCESS_SECRET')
      ? secretWindow(this.config, 'PATIENT_JWT_ACCESS_SECRET')
      : [];
    if (
      sid &&
      secrets.some((s) => verifyBoundCsrfToken(`${s}:csrf`, cookieToken, sid))
    ) {
      return true;
    }
    throw new ForbiddenException('CSRF token missing or invalid');
  }

  /**
   * T-203 / F-17: the token must be one the server issued for THIS session. The session id is
   * the verified access token's `sid` (set by JwtStrategy) or, where no principal exists yet
   * (refresh), the `sid` claim of the access cookie. With no session id to bind to, the plain
   * double-submit result stands. SIA-17: binding is mandatory. Legacy unbound tokens (issued
   * before binding shipped; every such session has long since refreshed) are refused unless
   * `CSRF_ALLOW_LEGACY_TOKEN=true`, a local-tooling escape hatch the env schema refuses in
   * production and that is ignored here whenever NODE_ENV is production.
   */
  private sessionBindingHolds(
    req: Request,
    cookies: Record<string, string | undefined>,
    cookieToken: string,
  ): boolean {
    if (!this.config) return true;
    const sid =
      (req as Request & { sessionId?: string }).sessionId ??
      unverifiedSid(cookies[CookieService.ACCESS_COOKIE]);
    if (!sid) return true;
    if (!isBoundCsrfToken(cookieToken)) {
      const legacyAllowed =
        this.config.get<string>('CSRF_ALLOW_LEGACY_TOKEN') === 'true' &&
        this.config.get<string>('NODE_ENV') !== 'production';
      if (!legacyAllowed) {
        throw new ForbiddenException('CSRF token missing or invalid');
      }
      return true;
    }
    // R1-5: tokens minted under the previous access secret stay valid for the rotation window.
    const holds = secretWindow(this.config, 'JWT_ACCESS_SECRET').some((s) =>
      verifyBoundCsrfToken(`${s}:csrf`, cookieToken, sid),
    );
    if (holds) return true;
    throw new ForbiddenException('CSRF token missing or invalid');
  }
}
