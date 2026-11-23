import { ForbiddenException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';

import { CsrfGuard } from './csrf.guard';
import { CookieService } from '../cookie.service';
import { issueBoundCsrfToken } from '../csrf-token.util';
import * as constantTimeUtil from '../../../common/utils/constant-time.util';
import {
  createMockExecutionContext,
  createMockReflector,
} from '../../../../test/utils/mock-factories';

describe('CsrfGuard (double-submit cookie)', () => {
  let guard: CsrfGuard;
  let reflector: ReturnType<typeof createMockReflector>;

  beforeEach(() => {
    reflector = createMockReflector();
    reflector.getAllAndOverride.mockReturnValue(false);
    guard = new CsrfGuard(reflector as unknown as Reflector);
  });

  const ctx = (req: {
    method: string;
    cookies?: Record<string, string>;
    headers?: Record<string, string | string[]>;
  }) => createMockExecutionContext({ headers: {}, cookies: {}, ...req });

  it.each(['GET', 'HEAD', 'OPTIONS'])(
    'allows safe method %s without checks',
    (method) => {
      expect(guard.canActivate(ctx({ method }))).toBe(true);
    },
  );

  it('allows a state-changing request that carries no auth cookie (bearer/webhook)', () => {
    expect(
      guard.canActivate(ctx({ method: 'POST', cookies: {}, headers: {} })),
    ).toBe(true);
  });

  it('allows when the CSRF header matches the CSRF cookie', () => {
    const req = ctx({
      method: 'POST',
      cookies: {
        [CookieService.ACCESS_COOKIE]: 'access',
        [CookieService.CSRF_COOKIE]: 'tok-123',
      },
      headers: { 'x-csrf-token': 'tok-123' },
    });
    expect(guard.canActivate(req)).toBe(true);
  });

  it('rejects a cookie-authed mutation with a missing CSRF header', () => {
    const req = ctx({
      method: 'POST',
      cookies: {
        [CookieService.ACCESS_COOKIE]: 'access',
        [CookieService.CSRF_COOKIE]: 'tok-123',
      },
      headers: {},
    });
    expect(() => guard.canActivate(req)).toThrow(ForbiddenException);
  });

  it('rejects a cookie-authed mutation with a mismatched, different-length CSRF token', () => {
    const req = ctx({
      method: 'POST',
      cookies: {
        [CookieService.ACCESS_COOKIE]: 'access',
        [CookieService.CSRF_COOKIE]: 'tok-123',
      },
      headers: { 'x-csrf-token': 'attacker' },
    });
    expect(() => guard.canActivate(req)).toThrow(ForbiddenException);
  });

  it('rejects a cookie-authed mutation with a mismatched, SAME-length CSRF token (ZT-H01)', () => {
    const req = ctx({
      method: 'POST',
      cookies: {
        [CookieService.ACCESS_COOKIE]: 'access',
        [CookieService.CSRF_COOKIE]: 'tok-123',
      },
      headers: { 'x-csrf-token': 'tok-456' }, // same length as 'tok-123', different content
    });
    expect(() => guard.canActivate(req)).toThrow(ForbiddenException);
  });

  it('uses the shared constant-time primitive for the comparison, with no direct equality on the token remaining (ZT-H01/FR-039 structural check)', () => {
    const spy = jest.spyOn(constantTimeUtil, 'constantTimeEqual');
    const req = ctx({
      method: 'POST',
      cookies: {
        [CookieService.ACCESS_COOKIE]: 'access',
        [CookieService.CSRF_COOKIE]: 'tok-123',
      },
      headers: { 'x-csrf-token': 'tok-123' },
    });
    expect(guard.canActivate(req)).toBe(true);
    expect(spy).toHaveBeenCalledWith('tok-123', 'tok-123');
    spy.mockRestore();

    const guardSource: string = CsrfGuard.toString();
    expect(guardSource).not.toMatch(/cookieToken\s*===\s*headerValue/);
  });

  it('accepts the first value when the CSRF header arrives as an array', () => {
    const req = ctx({
      method: 'PUT',
      cookies: {
        [CookieService.ACCESS_COOKIE]: 'access',
        [CookieService.CSRF_COOKIE]: 'tok-123',
      },
      headers: { 'x-csrf-token': ['tok-123', 'second'] },
    });
    expect(guard.canActivate(req)).toBe(true);
  });

  it('enforces CSRF when only the refresh cookie is present', () => {
    const req = ctx({
      method: 'POST',
      cookies: { [CookieService.REFRESH_COOKIE]: 'refresh' },
      headers: {},
    });
    expect(() => guard.canActivate(req)).toThrow(ForbiddenException);
  });

  it('allows a @SkipCsrf() route (e.g. login) even with a stale auth cookie and no CSRF header', () => {
    // Reproduces the real bug: browser still carries a stale access_token
    // cookie (path overlap with /api/v1/auth/*) from an expired session, and
    // the readable csrf_token cookie was cleared client-side — login must
    // still succeed because the handler never reads that stale cookie.
    reflector.getAllAndOverride.mockReturnValue(true);
    const req = ctx({
      method: 'POST',
      cookies: { [CookieService.ACCESS_COOKIE]: 'stale-access-token' },
      headers: {},
    });
    expect(guard.canActivate(req)).toBe(true);
  });

  describe('session binding (T-203 / F-17)', () => {
    const SECRET = 'jwt-access-secret';
    const makeGuard = (allowLegacy?: string, nodeEnv?: string) => {
      const r = createMockReflector();
      r.getAllAndOverride.mockReturnValue(false);
      const config = {
        get: (k: string) =>
          k === 'CSRF_ALLOW_LEGACY_TOKEN'
            ? allowLegacy
            : k === 'NODE_ENV'
              ? nodeEnv
              : undefined,
        getOrThrow: () => SECRET,
      };
      return new CsrfGuard(r as unknown as Reflector, config as never);
    };
    const reqWith = (token: string, sessionId?: string, accessSid?: string) => {
      const b64 = (o: object) =>
        Buffer.from(JSON.stringify(o)).toString('base64url');
      return createMockExecutionContext({
        method: 'POST',
        sessionId,
        cookies: {
          [CookieService.ACCESS_COOKIE]: accessSid
            ? `${b64({})}.${b64({ sid: accessSid })}.sig`
            : 'access',
          [CookieService.CSRF_COOKIE]: token,
        },
        headers: { 'x-csrf-token': token },
      });
    };

    it('accepts a token bound to the verified session', () => {
      const t = issueBoundCsrfToken(`${SECRET}:csrf`, 'sid-1');
      expect(makeGuard().canActivate(reqWith(t, 'sid-1'))).toBe(true);
    });

    it('rejects a planted token: cookie and header match, but it is bound to another session', () => {
      const planted = issueBoundCsrfToken(`${SECRET}:csrf`, 'attacker-sid');
      expect(() =>
        makeGuard().canActivate(reqWith(planted, 'victim-sid')),
      ).toThrow(ForbiddenException);
    });

    it('uses the access cookie sid where no principal exists yet (refresh)', () => {
      const t = issueBoundCsrfToken(`${SECRET}:csrf`, 'sid-9');
      expect(makeGuard().canActivate(reqWith(t, undefined, 'sid-9'))).toBe(
        true,
      );
      expect(() =>
        makeGuard().canActivate(reqWith(t, undefined, 'sid-10')),
      ).toThrow(ForbiddenException);
    });

    it('SIA-17: refuses a legacy unbound token by default and with CSRF_ALLOW_LEGACY_TOKEN=false', () => {
      const legacy = 'a'.repeat(64);
      expect(() => makeGuard().canActivate(reqWith(legacy, 'sid-1'))).toThrow(
        ForbiddenException,
      );
      expect(() =>
        makeGuard('false').canActivate(reqWith(legacy, 'sid-1')),
      ).toThrow(ForbiddenException);
    });

    it('SIA-17: CSRF_ALLOW_LEGACY_TOKEN=true re-opens the legacy path outside production only', () => {
      const legacy = 'a'.repeat(64);
      expect(
        makeGuard('true', 'development').canActivate(reqWith(legacy, 'sid-1')),
      ).toBe(true);
      expect(() =>
        makeGuard('true', 'production').canActivate(reqWith(legacy, 'sid-1')),
      ).toThrow(ForbiddenException);
    });
  });
});
