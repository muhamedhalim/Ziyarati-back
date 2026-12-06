import { Body, Controller, Get, Headers, Put } from '@nestjs/common';
import { ApiHeader, ApiOperation, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';

import { PatientRoute } from '../auth/decorators/patient-route.decorator';
import { CurrentPatient } from '../patient-auth/decorators/current-patient.decorator';
import type { PatientPrincipal } from '../patient-auth/patient-auth.constants';
import { UpdatePreferencesDto } from './dto/account.dto';
import {
  PATIENT_PORTAL_CHANGE_THROTTLE,
  PATIENT_PORTAL_READ_THROTTLE,
} from './patient-portal.throttle';
import {
  CONSENT_WORDING_HEADER,
  PreferencesService,
} from './preferences.service';

/**
 * Spec 022 (T054) — `/patient/preferences` (contracts/patient-portal-api.md §Preferences & consent).
 * A change names the consent wording the page showed (`X-Consent-Wording`).
 */
@ApiTags('Patient preferences (ZiyaraBooking)')
@Controller('patient/preferences')
export class PreferencesController {
  constructor(private readonly preferences: PreferencesService) {}

  @ApiOperation({
    summary: 'My reminders, recalls, channels and per-clinic marketing',
  })
  @PatientRoute()
  @Throttle(PATIENT_PORTAL_READ_THROTTLE)
  @Get()
  get(@CurrentPatient() me: PatientPrincipal) {
    return this.preferences.get(me);
  }

  @ApiOperation({ summary: 'Change my preferences (partial)' })
  @ApiHeader({ name: 'X-Consent-Wording', required: true })
  @PatientRoute()
  @Throttle(PATIENT_PORTAL_CHANGE_THROTTLE)
  @Put()
  update(
    @CurrentPatient() me: PatientPrincipal,
    @Body() dto: UpdatePreferencesDto,
    @Headers(CONSENT_WORDING_HEADER) wording?: string,
  ) {
    return this.preferences.update(me, dto, wording);
  }
}
