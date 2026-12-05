import {
  Body,
  Controller,
  HttpCode,
  HttpStatus,
  Post,
  Req,
  Res,
} from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import type { Request, Response } from 'express';

import { getClientAddress } from '../../config/trust-proxy';
import {
  PatientRoute,
  PatientSessionRoute,
} from '../auth/decorators/patient-route.decorator';
import { Public } from '../auth/decorators/public.decorator';
import { SkipCsrf } from '../auth/decorators/skip-csrf.decorator';
import { CurrentPatient } from './decorators/current-patient.decorator';
import { RequestOtpDto, VerifyOtpDto } from './dto/otp.dto';
import {
  PATIENT_ACCESS_TTL_SECONDS,
  PATIENT_COOKIE,
  PATIENT_OTP_REQUEST_THROTTLE,
  PATIENT_OTP_VERIFY_THROTTLE,
  PATIENT_REFRESH_THROTTLE,
  type PatientPrincipal,
} from './patient-auth.constants';
import {
  PatientAuthService,
  type PatientClientContext,
} from './patient-auth.service';
import { PatientCookieService } from './patient-cookie.service';

export function patientClientContext(req: Request): PatientClientContext {
  return {
    client: getClientAddress(req) ?? 'unknown',
    userAgent: req.get?.('user-agent') ?? null,
  };
}

function cookie(req: Request, name: string): string | undefined {
  const v = (req.cookies as Record<string, unknown> | undefined)?.[name];
  return typeof v === 'string' && v.length > 0 ? v : undefined;
}

/**
 * Spec 022, task T024 — ZiyaraBooking patient sign-in by phone + OTP
 * (contracts/patient-auth.md). Separate from the staff `/auth/*` routes, secrets, cookies and
 * tables. Session tokens travel only in host-only cookies, never in a response body.
 * Every route is a 404 while PATIENT_OTP_ENABLED is off.
 */
@ApiTags('Patient auth (ZiyaraBooking)')
@Controller('patient-auth')
export class PatientAuthController {
  constructor(
    private readonly auth: PatientAuthService,
    private readonly cookies: PatientCookieService,
  ) {}

  @ApiOperation({
    summary: 'Send a sign-in code to a mobile number',
    description:
      'Same answer whether or not the number has an account. 422 PHONE_INVALID / PHONE_NOT_SUPPORTED, 429 OTP_RATE_LIMITED (`retryAfterSeconds`), 503 OTP_DELIVERY_UNAVAILABLE.',
  })
  @Public()
  @SkipCsrf()
  @Throttle(PATIENT_OTP_REQUEST_THROTTLE)
  @Post('otp/request')
  @HttpCode(HttpStatus.ACCEPTED)
  requestCode(@Body() dto: RequestOtpDto, @Req() req: Request) {
    return this.auth.requestLoginCode(
      dto.phone,
      dto.locale,
      patientClientContext(req),
    );
  }

  @ApiOperation({
    summary: 'Verify the code; sign in (creating the account on first use)',
    description:
      'Sets `zb_pat`, `zb_pat_rt` and `zb_pat_csrf`. 400 OTP_INVALID (one code for wrong, expired, used or unknown), 423 OTP_LOCKED.',
  })
  @Public()
  @SkipCsrf()
  @Throttle(PATIENT_OTP_VERIFY_THROTTLE)
  @Post('otp/verify')
  @HttpCode(HttpStatus.OK)
  async verifyCode(
    @Body() dto: VerifyOtpDto,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    const { session, body } = await this.auth.verifyLoginCode(
      dto.challengeId,
      dto.code,
      patientClientContext(req),
    );
    this.cookies.setSession(res, session);
    return body;
  }

  @ApiOperation({
    summary: 'Rotate the patient session (refresh cookie)',
    description:
      'Replaying a rotated refresh token revokes the whole session (401 SESSION_REVOKED). Requires `X-CSRF-Token`.',
  })
  @PatientSessionRoute()
  @Throttle(PATIENT_REFRESH_THROTTLE)
  @Post('refresh')
  @HttpCode(HttpStatus.OK)
  async refresh(
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    try {
      const session = await this.auth.refresh(
        cookie(req, PATIENT_COOKIE.REFRESH),
        patientClientContext(req),
      );
      this.cookies.setSession(res, session);
      return { expiresInSeconds: PATIENT_ACCESS_TTL_SECONDS };
    } catch (err) {
      // A dead session must not leave a stale "signed in" hint behind.
      this.cookies.clear(res);
      throw err;
    }
  }

  @ApiOperation({
    summary: 'Sign out of this device',
    description:
      'Works with an expired access token (uses the refresh cookie). Idempotent. Requires `X-CSRF-Token` when a session cookie is present.',
  })
  @PatientSessionRoute()
  @Post('logout')
  @HttpCode(HttpStatus.NO_CONTENT)
  async logout(
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ): Promise<void> {
    await this.auth.logout(
      cookie(req, PATIENT_COOKIE.REFRESH),
      cookie(req, PATIENT_COOKIE.ACCESS),
    );
    this.cookies.clear(res);
  }

  @ApiOperation({ summary: 'Sign out of every device' })
  @PatientRoute()
  @Post('logout-all')
  @HttpCode(HttpStatus.NO_CONTENT)
  async logoutAll(
    @CurrentPatient() me: PatientPrincipal,
    @Res({ passthrough: true }) res: Response,
  ): Promise<void> {
    await this.auth.logoutAll(me.id);
    this.cookies.clear(res);
  }
}
