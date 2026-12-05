import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Post,
  Req,
} from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import type { Request } from 'express';

import { PatientRoute } from '../auth/decorators/patient-route.decorator';
import { CurrentPatient } from './decorators/current-patient.decorator';
import {
  PhoneChangeRequestNewDto,
  PhoneChangeVerifyNewDto,
  VerifyChallengeDto,
} from './dto/otp.dto';
import {
  PATIENT_OTP_REQUEST_THROTTLE,
  PATIENT_OTP_VERIFY_THROTTLE,
  type PatientPrincipal,
} from './patient-auth.constants';
import { patientClientContext } from './patient-auth.controller';
import { PatientAuthService } from './patient-auth.service';
import { PhoneChangeService } from './phone-change.service';

/**
 * Spec 022, tasks T024/T026 — the signed-in patient's own account. Every route is a
 * `@PatientRoute()`: authorised by the `zb_pat` cookie alone, acting only on `request.patient`
 * (no id in any path or body), CSRF-checked on POST.
 */
@ApiTags('Patient account (ZiyaraBooking)')
@Controller('patient')
export class PatientController {
  constructor(
    private readonly auth: PatientAuthService,
    private readonly phoneChange: PhoneChangeService,
  ) {}

  @ApiOperation({ summary: 'The signed-in patient profile' })
  @PatientRoute()
  @Get('me')
  me(@CurrentPatient() me: PatientPrincipal) {
    return this.auth.me(me.id);
  }

  @ApiOperation({
    summary: 'Phone change 1/4 — send a code to the current number',
  })
  @PatientRoute()
  @Throttle(PATIENT_OTP_REQUEST_THROTTLE)
  @Post('account/phone-change/start')
  @HttpCode(HttpStatus.ACCEPTED)
  start(@CurrentPatient() me: PatientPrincipal, @Req() req: Request) {
    return this.phoneChange.start(me, patientClientContext(req).client);
  }

  @ApiOperation({ summary: 'Phone change 2/4 — verify the current number' })
  @PatientRoute()
  @Throttle(PATIENT_OTP_VERIFY_THROTTLE)
  @Post('account/phone-change/verify-old')
  @HttpCode(HttpStatus.OK)
  verifyOld(
    @CurrentPatient() me: PatientPrincipal,
    @Body() dto: VerifyChallengeDto,
    @Req() req: Request,
  ) {
    return this.phoneChange.verifyOld(
      me,
      dto.challengeId,
      dto.code,
      patientClientContext(req).client,
    );
  }

  @ApiOperation({ summary: 'Phone change 3/4 — send a code to the new number' })
  @PatientRoute()
  @Throttle(PATIENT_OTP_REQUEST_THROTTLE)
  @Post('account/phone-change/request-new')
  @HttpCode(HttpStatus.ACCEPTED)
  requestNew(
    @CurrentPatient() me: PatientPrincipal,
    @Body() dto: PhoneChangeRequestNewDto,
    @Req() req: Request,
  ) {
    return this.phoneChange.requestNew(
      me,
      dto.changeToken,
      dto.newPhone,
      patientClientContext(req).client,
    );
  }

  @ApiOperation({
    summary: 'Phone change 4/4 — verify the new number',
    description:
      'Changes the sign-in number and ends every other session. 409 PHONE_CHANGE_UNAVAILABLE (generic).',
  })
  @PatientRoute()
  @Throttle(PATIENT_OTP_VERIFY_THROTTLE)
  @Post('account/phone-change/verify-new')
  @HttpCode(HttpStatus.OK)
  verifyNew(
    @CurrentPatient() me: PatientPrincipal,
    @Body() dto: PhoneChangeVerifyNewDto,
    @Req() req: Request,
  ) {
    return this.phoneChange.verifyNew(
      me,
      dto.changeToken,
      dto.challengeId,
      dto.code,
      patientClientContext(req).client,
    );
  }
}
