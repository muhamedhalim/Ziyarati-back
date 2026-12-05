import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Post,
  Query,
} from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';

import { PatientRoute } from '../auth/decorators/patient-route.decorator';
import { CurrentPatient } from '../patient-auth/decorators/current-patient.decorator';
import type { PatientPrincipal } from '../patient-auth/patient-auth.constants';
import { ConfirmCancellationDto } from '../patient-actions/dto/confirm-cancellation.dto';
import { ConfirmRescheduleDto } from '../patient-actions/dto/confirm-reschedule.dto';
import { RescheduleAvailabilityQueryDto } from '../patient-actions/dto/reschedule-availability-query.dto';
import {
  ClaimPatientAppointmentDto,
  ListPatientAppointmentsQueryDto,
} from './dto/patient-appointments.dto';
import { PatientAppointmentsService } from './patient-appointments.service';
import {
  PATIENT_PORTAL_CHANGE_THROTTLE,
  PATIENT_PORTAL_READ_THROTTLE,
} from './patient-portal.throttle';

/**
 * Spec 022 (T050, T051) — `/patient/appointments`: the signed-in patient's appointments at every
 * clinic, and the same cancel / reschedule the signed-link page offers. `@PatientRoute()` (the
 * `zb_pat` session; CSRF on POST). Every id is resolved through this patient's own links: another
 * patient's appointment is a 404. The bodies carry the same fields as the signed-link routes — the
 * branch, service and doctor always come from the existing appointment.
 */
@ApiTags('Patient appointments (ZiyaraBooking)')
@Controller('patient/appointments')
export class PatientAppointmentsController {
  constructor(private readonly appointments: PatientAppointmentsService) {}

  @ApiOperation({ summary: 'List my upcoming or past appointments' })
  @PatientRoute()
  @Throttle(PATIENT_PORTAL_READ_THROTTLE)
  @Get()
  list(
    @CurrentPatient() me: PatientPrincipal,
    @Query() query: ListPatientAppointmentsQueryDto,
  ) {
    return this.appointments.list(me, query);
  }

  @ApiOperation({ summary: 'One of my appointments' })
  @PatientRoute()
  @Throttle(PATIENT_PORTAL_READ_THROTTLE)
  @Get(':id')
  get(@CurrentPatient() me: PatientPrincipal, @Param('id') id: string) {
    return this.appointments.get(me, id);
  }

  @ApiOperation({ summary: 'Times I can move one of my appointments to' })
  @PatientRoute()
  @Throttle(PATIENT_PORTAL_READ_THROTTLE)
  @Get(':id/availability')
  availability(
    @CurrentPatient() me: PatientPrincipal,
    @Param('id') id: string,
    @Query() query: RescheduleAvailabilityQueryDto,
  ) {
    return this.appointments.availability(me, id, query.from, query.to);
  }

  @ApiOperation({
    summary: 'Cancel one of my appointments (clinic policy applies)',
  })
  @PatientRoute()
  @Throttle(PATIENT_PORTAL_CHANGE_THROTTLE)
  @Post(':id/cancel')
  @HttpCode(HttpStatus.OK)
  cancel(
    @CurrentPatient() me: PatientPrincipal,
    @Param('id') id: string,
    @Body() dto: ConfirmCancellationDto,
  ) {
    return this.appointments.cancel(me, id, dto.reason);
  }

  @ApiOperation({
    summary: 'Move one of my appointments (clinic policy applies)',
  })
  @PatientRoute()
  @Throttle(PATIENT_PORTAL_CHANGE_THROTTLE)
  @Post(':id/reschedule')
  @HttpCode(HttpStatus.OK)
  reschedule(
    @CurrentPatient() me: PatientPrincipal,
    @Param('id') id: string,
    @Body() dto: ConfirmRescheduleDto,
  ) {
    return this.appointments.rescheduleTo(me, id, dto.startAt);
  }

  @ApiOperation({
    summary:
      "Claim an appointment booked on my number as mine or a family member's",
  })
  @PatientRoute()
  @Throttle(PATIENT_PORTAL_CHANGE_THROTTLE)
  @Post(':id/claim')
  @HttpCode(HttpStatus.OK)
  claim(
    @CurrentPatient() me: PatientPrincipal,
    @Param('id') id: string,
    @Body() dto: ClaimPatientAppointmentDto,
  ) {
    return this.appointments.claim(me, id, dto.asDependentId);
  }
}
