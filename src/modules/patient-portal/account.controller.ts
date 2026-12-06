import {
  Body,
  Controller,
  Delete,
  HttpCode,
  HttpStatus,
  Patch,
  Res,
} from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import type { Response } from 'express';

import { PatientRoute } from '../auth/decorators/patient-route.decorator';
import { CurrentPatient } from '../patient-auth/decorators/current-patient.decorator';
import type { PatientPrincipal } from '../patient-auth/patient-auth.constants';
import { PatientCookieService } from '../patient-auth/patient-cookie.service';
import { AccountService } from './account.service';
import { UpdateAccountDto } from './dto/account.dto';
import { PATIENT_PORTAL_CHANGE_THROTTLE } from './patient-portal.throttle';

/**
 * Spec 022 (T056) — `PATCH` / `DELETE /patient/account` (contracts/patient-portal-api.md §Account).
 * Acts only on the signed-in patient; deleting also clears the session cookies.
 */
@ApiTags('Patient account (ZiyaraBooking)')
@Controller('patient/account')
export class AccountController {
  constructor(
    private readonly account: AccountService,
    private readonly cookies: PatientCookieService,
  ) {}

  @ApiOperation({ summary: 'Edit my profile' })
  @PatientRoute()
  @Throttle(PATIENT_PORTAL_CHANGE_THROTTLE)
  @Patch()
  update(
    @CurrentPatient() me: PatientPrincipal,
    @Body() dto: UpdateAccountDto,
  ) {
    return this.account.update(me, dto);
  }

  @ApiOperation({ summary: 'Delete my account (clinic records are untouched)' })
  @PatientRoute()
  @Throttle(PATIENT_PORTAL_CHANGE_THROTTLE)
  @Delete()
  @HttpCode(HttpStatus.NO_CONTENT)
  async remove(
    @CurrentPatient() me: PatientPrincipal,
    @Res({ passthrough: true }) res: Response,
  ): Promise<void> {
    await this.account.remove(me);
    this.cookies.clear(res);
  }
}
