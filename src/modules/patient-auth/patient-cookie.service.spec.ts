import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { ConfigService } from '@nestjs/config';

import { verifyBoundCsrfToken } from '../auth/csrf-token.util';
import { CookieService } from '../auth/cookie.service';
import { PATIENT_COOKIE } from './patient-auth.constants';
import { PatientCookieService } from './patient-cookie.service';

const SECRET = 'patient-access-secret-0123456789abcdef01234567';
const SID = '0b8f6b7e-1f2a-4c3d-9e8f-0a1b2c3d4e5f';

function fakeRes() {
  const set: Array<{
    name: string;
    value: string;
    opts: Record<string, unknown>;
  }> = [];
  const cleared: Array<{ name: string; opts: Record<string, unknown> }> = [];
  return {
    set,
    cleared,
    cookie: (name: string, value: string, opts: Record<string, unknown>) =>
      set.push({ name, value, opts }),
    clearCookie: (name: string, opts: Record<string, unknown>) =>
      cleared.push({ name, opts }),
  };
}

function svc(env: Record<string, string> = {}) {
  return new PatientCookieService(
    new ConfigService({
      PATIENT_JWT_ACCESS_SECRET: SECRET,
      // Present on purpose: patient cookies must ignore every domain setting.
      COOKIE_DOMAIN: '.ziyaratech.com',
      CSRF_COOKIE_DOMAIN: '.ziyaratech.com',
      ...env,
    }),
  );
}

describe('PatientCookieService (spec 022, contracts/patient-auth.md §Cookies)', () => {
  it('sets the three cookies host-only with the contract paths, flags and lifetimes', () => {
    const res = fakeRes();
    const csrf = svc({ NODE_ENV: 'production' }).setSession(res as never, {
      accessToken: 'a.b.c',
      refreshToken: `${SID}.xyz`,
      sid: SID,
    });
    const by = Object.fromEntries(res.set.map((c) => [c.name, c]));
    expect(by.zb_pat.opts).toMatchObject({
      httpOnly: true,
      secure: true,
      sameSite: 'lax',
      path: '/api/v1',
      maxAge: 900_000,
    });
    expect(by.zb_pat_rt.opts).toMatchObject({
      httpOnly: true,
      secure: true,
      sameSite: 'strict',
      path: '/api/v1/patient-auth',
      maxAge: 30 * 24 * 3600 * 1000,
    });
    expect(by.zb_pat_csrf.opts).toMatchObject({
      httpOnly: false,
      secure: true,
      sameSite: 'lax',
      path: '/',
    });
    for (const c of res.set) expect(c.opts.domain).toBeUndefined();
    expect(by.zb_pat_csrf.value).toBe(csrf);
    expect(verifyBoundCsrfToken(`${SECRET}:csrf`, csrf, SID)).toBe(true);
  });

  it('is not Secure outside production (local http development)', () => {
    const res = fakeRes();
    svc({ NODE_ENV: 'development' }).setSession(res as never, {
      accessToken: 'a',
      refreshToken: 'r',
      sid: SID,
    });
    for (const c of res.set) expect(c.opts.secure).toBe(false);
  });

  it('clears with the same paths it set', () => {
    const res = fakeRes();
    svc().clear(res as never);
    expect(res.cleared.map((c) => [c.name, c.opts.path])).toEqual([
      ['zb_pat', '/api/v1'],
      ['zb_pat_rt', '/api/v1/patient-auth'],
      ['zb_pat_csrf', '/'],
    ]);
  });

  it('never shares a name with a staff cookie', () => {
    const staff = [
      CookieService.ACCESS_COOKIE,
      CookieService.REFRESH_COOKIE,
      CookieService.CSRF_COOKIE,
    ];
    for (const name of Object.values(PATIENT_COOKIE))
      expect(staff).not.toContain(name);
  });

  it('CsrfGuard checks exactly these cookie names', () => {
    const guard = readFileSync(
      join(__dirname, '..', 'auth', 'guards', 'csrf.guard.ts'),
      'utf8',
    );
    for (const name of Object.values(PATIENT_COOKIE))
      expect(guard).toContain(`cookies.${name}`);
  });
});
