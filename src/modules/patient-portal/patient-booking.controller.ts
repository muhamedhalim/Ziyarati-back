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

import { PatientRoute } from '../auth/decorators/patient-route.decorator';
import { CurrentPatient } from '../patient-auth/decorators/current-patient.decorator';
import type { PatientPrincipal } from '../patient-auth/patient-auth.constants';
import { PUBLIC_BOOKING_CONFIRM_THROTTLE } from '../public-booking/public-booking.throttle';
import { PublicBookingSessionService } from '../public-booking/public-booking-session.service';
import { PatientConfirmBookingDto } from './dto/patient-booking.dto';
import { PatientBookingService } from './patient-booking.service';

/**
 * Spec 022 (T041) — `POST /patient/bookings/confirm`. A `@PatientRoute()` (the `zb_pat` session,
 * CSRF-checked; 404 while PATIENT_OTP_ENABLED is off) that books the selection held by the same
 * `guest_token` + `booking_session_id` cookies the public step-by-step routes use. The body names
 * no resource: see `PatientBookingService`.
 *
 * Same throttle as the anonymous confirm (10/min per client).
 */
@ApiTags('Patient bookings (ZiyaraBooking)')
@Controller('patient/bookings')
export class PatientBookingController {
  constructor(
    private readonly sessions: PublicBookingSessionService,
    private readonly bookings: PatientBookingService,
  ) {}

  @ApiOperation({
    summary: 'Confirm the current booking selection as the signed-in patient',
  })
  @PatientRoute()
  @Throttle(PUBLIC_BOOKING_CONFIRM_THROTTLE)
  @Post('confirm')
  @HttpCode(HttpStatus.OK)
  async confirm(
    @CurrentPatient() me: PatientPrincipal,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
    @Body() dto: PatientConfirmBookingDto,
  ) {
    const session = await this.sessions.resolve(req, res);
    return this.bookings.confirm(me, session, dto);
  }
}
