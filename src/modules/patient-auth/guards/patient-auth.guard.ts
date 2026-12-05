import { ExecutionContext, Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Request } from 'express';

import { AppError, ErrorCode } from '../../../common/errors';
import type { PatientAccessGuardLike } from '../../auth/guards/patient-access.token';
import {
  PATIENT_COOKIE,
  type PatientPrincipal,
} from '../patient-auth.constants';
import { PatientTokenService } from '../patient-token.service';

/**
 * Spec 022, task T023 — authenticates a `@PatientRoute()`. Invoked by the global `JwtAuthGuard`
 * (never registered on its own), so the principal exists before every later global guard runs.
 *
 * Reads ONLY the `zb_pat` cookie: a staff `access_token`, a guest token or a bearer header is never
 * considered, so any of them on a patient route is a 401. The token must verify under the patient
 * secret with the patient type and audience, and its session family must still be live (logout,
 * logout-all, phone change and refresh-token replay all end it at once).
 *
 * Patient routes do not exist while PATIENT_OTP_ENABLED is off (404).
 */
@Injectable()
export class PatientAccessGuard implements PatientAccessGuardLike {
  constructor(
    private readonly tokens: PatientTokenService,
    private readonly config: ConfigService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    if (this.config.get<string>('PATIENT_OTP_ENABLED') !== 'true') {
      throw new AppError(ErrorCode.NOT_FOUND);
    }
    const req = context
      .switchToHttp()
      .getRequest<Request & { patient?: PatientPrincipal }>();
    const token = (
      req.cookies as Record<string, string | undefined> | undefined
    )?.[PATIENT_COOKIE.ACCESS];
    if (!token) throw new AppError(ErrorCode.UNAUTHORIZED);
    const principal = await this.tokens.verifyAccess(token);
    if (!(await this.tokens.isSessionLive(principal.id, principal.sid))) {
      throw new AppError(ErrorCode.SESSION_REVOKED);
    }
    req.patient = principal;
    return true;
  }
}
