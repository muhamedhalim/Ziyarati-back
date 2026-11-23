import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PassportStrategy } from '@nestjs/passport';
import {
  ExtractJwt,
  Strategy,
  type JwtFromRequestFunction,
} from 'passport-jwt';
import type { Request } from 'express';
import { AuthService } from '../auth.service';
import { CookieService } from '../cookie.service';
import { AuthenticatedUser } from '../interfaces/authenticated-user.interface';
import { JwtPayload } from '../interfaces/jwt-payload.interface';
import { AppError, ErrorCode } from '../../../common/errors';
import { pickSecretForToken, secretWindow } from '../jwt-secret-window';
import { sessionlessAccessTokensAllowed } from '../session-id-policy';
import type { PreloadedTenantRequest } from '../../../core/tenant-context/preloaded-tenant.types';

@Injectable()
export class JwtStrategy extends PassportStrategy(Strategy, 'jwt') {
  constructor(
    private readonly config: ConfigService,
    private readonly authService: AuthService,
  ) {
    // Primary source: the HttpOnly access_token cookie. In non-production we
    // also accept the Bearer header so Swagger / API tooling keeps working.
    const cookieExtractor: JwtFromRequestFunction = (req: Request) =>
      (req?.cookies?.[CookieService.ACCESS_COOKIE] as string | undefined) ??
      null;

    const extractors: JwtFromRequestFunction[] = [cookieExtractor];
    if (config.get<string>('NODE_ENV') !== 'production') {
      extractors.push(ExtractJwt.fromAuthHeaderAsBearerToken());
    }

    super({
      jwtFromRequest: ExtractJwt.fromExtractors(extractors),
      ignoreExpiration: false,
      algorithms: ['HS256'],
      // R1-5: during a rotation window the previous secret is also accepted (never for signing).
      secretOrKeyProvider: (_req, rawJwt, done) => {
        try {
          const secrets = secretWindow(config, 'JWT_ACCESS_SECRET');
          done(null, pickSecretForToken(String(rawJwt ?? ''), secrets));
        } catch (err) {
          done(err as Error);
        }
      },
      passReqToCallback: true,
    });
  }

  /**
   * Passport calls this with the decoded, signature-verified payload. We
   * resolve the live user (roles/permissions may have changed since the token
   * was issued) and return the principal stored on `request.user`.
   *
   * Also stashes the `Tenant` row this same lookup already loaded onto the
   * request (`preloadedTenant`) so `ActiveTenantGuard` can reuse it instead
   * of re-querying the identical tenant by id a second time (PERF-BE-003) —
   * see `preloaded-tenant.types.ts` for why this is request-scoped, not part
   * of the returned principal.
   *
   * Tokens carrying a `sid` are also refused once that session is logged out
   * (see `AuthService.isSessionLive`).
   */
  async validate(
    req: Request,
    payload: JwtPayload,
  ): Promise<AuthenticatedUser> {
    if (payload.type !== 'access') {
      throw new AppError(ErrorCode.UNAUTHORIZED, {
        message: 'Invalid token type',
      });
    }
    // SIA-01: the server never mints an access token without `sid` any more, so
    // one without it can only be forged with the signing secret. Refuse it
    // instead of skipping the session check below.
    if (
      payload.sid === undefined &&
      !sessionlessAccessTokensAllowed(this.config)
    ) {
      throw new AppError(ErrorCode.UNAUTHORIZED, {
        message: 'Session has ended',
      });
    }
    // A signed, unexpired token is not enough: its session must not have been
    // logged out since it was issued (SEC-02). Run alongside the principal
    // lookup so the check adds no round trip of latency
    const [{ principal, tenant }, sessionLive] = await Promise.all([
      this.authService.buildAuthenticatedUserWithTenant(payload.sub),
      payload.sid === undefined
        ? true
        : this.authService.isSessionLive(payload.sid),
    ]);
    if (!sessionLive) {
      throw new AppError(ErrorCode.UNAUTHORIZED, {
        message: 'Session has ended',
      });
    }
    (req as PreloadedTenantRequest).preloadedTenant = tenant;
    // The VERIFIED session id, for CsrfGuard's session-bound token check (T-203).
    (req as Request & { sessionId?: string }).sessionId = payload.sid;
    return principal;
  }
}
