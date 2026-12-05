import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { CookieOptions, Response } from 'express';

import { issueBoundCsrfToken } from '../auth/csrf-token.util';
import { secretWindow } from '../auth/jwt-secret-window';
import {
  PATIENT_ACCESS_TTL_SECONDS,
  PATIENT_COOKIE,
  PATIENT_COOKIE_PATH,
  PATIENT_REFRESH_TTL_SECONDS,
} from './patient-auth.constants';

/**
 * Spec 022 — patient session cookies (contracts/patient-auth.md §Cookies).
 *
 * They are set through the marketplace's same-origin proxy, so they are HOST-ONLY on the
 * marketplace host: no `domain` is ever set (never COOKIE_DOMAIN / CSRF_COOKIE_DOMAIN), and the
 * names differ from the staff cookies, so the two sessions can never collide or be confused.
 *
 *  - `zb_pat`      HttpOnly, path /api/v1, SameSite=Lax, 15 min — the access token
 *  - `zb_pat_rt`   HttpOnly, path /api/v1/patient-auth, SameSite=Strict, 30 days — refresh
 *  - `zb_pat_csrf` readable, path /, SameSite=Lax, 30 days — double-submit token bound to the
 *                  session id; also the marketplace's "signed in" hint. Carries no authority.
 */
@Injectable()
export class PatientCookieService {
  constructor(private readonly config: ConfigService) {}

  private get secure(): boolean {
    return this.config.get<string>('NODE_ENV') === 'production';
  }

  /** Session-bound CSRF key, derived from (never equal to) the patient access secret. */
  csrfSecrets(): string[] {
    return secretWindow(this.config, 'PATIENT_JWT_ACCESS_SECRET').map(
      (s) => `${s}:csrf`,
    );
  }

  private access(): CookieOptions {
    return {
      httpOnly: true,
      secure: this.secure,
      sameSite: 'lax',
      path: PATIENT_COOKIE_PATH.ACCESS,
    };
  }

  private refresh(): CookieOptions {
    return {
      httpOnly: true,
      secure: this.secure,
      sameSite: 'strict',
      path: PATIENT_COOKIE_PATH.REFRESH,
    };
  }

  private csrf(): CookieOptions {
    return {
      httpOnly: false,
      secure: this.secure,
      sameSite: 'lax',
      path: PATIENT_COOKIE_PATH.CSRF,
    };
  }

  /** Sets all three cookies for a session; returns the CSRF token. */
  setSession(
    res: Response,
    session: { accessToken: string; refreshToken: string; sid: string },
  ): string {
    res.cookie(PATIENT_COOKIE.ACCESS, session.accessToken, {
      ...this.access(),
      maxAge: PATIENT_ACCESS_TTL_SECONDS * 1000,
    });
    res.cookie(PATIENT_COOKIE.REFRESH, session.refreshToken, {
      ...this.refresh(),
      maxAge: PATIENT_REFRESH_TTL_SECONDS * 1000,
    });
    const csrf = issueBoundCsrfToken(this.csrfSecrets()[0], session.sid);
    res.cookie(PATIENT_COOKIE.CSRF, csrf, {
      ...this.csrf(),
      maxAge: PATIENT_REFRESH_TTL_SECONDS * 1000,
    });
    return csrf;
  }

  /** Clears all three. Path/options match how they were set. */
  clear(res: Response): void {
    res.clearCookie(PATIENT_COOKIE.ACCESS, this.access());
    res.clearCookie(PATIENT_COOKIE.REFRESH, this.refresh());
    res.clearCookie(PATIENT_COOKIE.CSRF, this.csrf());
  }
}
