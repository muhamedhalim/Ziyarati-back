import {
  Body,
  Controller,
  HttpCode,
  HttpStatus,
  Param,
  Post,
  Req,
  Res,
} from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import type { Request, Response } from 'express';

import { ATTRIBUTION_COOKIE } from '../attribution/attribution.constants';
import { AttributionService } from '../attribution/attribution.service';
import { PatientRoute } from '../auth/decorators/patient-route.decorator';
import { CurrentPatient } from '../patient-auth/decorators/current-patient.decorator';
import type { PatientPrincipal } from '../patient-auth/patient-auth.constants';
import {
  PUBLIC_AVAILABILITY_THROTTLE,
  PUBLIC_BOOKING_CONFIRM_THROTTLE,
} from '../public-booking/public-booking.throttle';
import { BookingSessionDto } from '../public-booking/dto/public-booking.dto';
import { ChatPatientService } from '../public-booking/chat-patient.service';
import { PublicBookingSessionService } from '../public-booking/public-booking-session.service';
import { PatientConfirmBookingDto } from './dto/patient-booking.dto';
import { PatientBookingService } from './patient-booking.service';
import { PATIENT_PORTAL_CHANGE_THROTTLE } from './patient-portal.throttle';
import { RebookService } from './rebook.service';

/**
 * Spec 022 (T041) — `POST /patient/bookings/confirm`. A `@PatientRoute()` (the `zb_pat` session,
 * CSRF-checked; 404 while PATIENT_OTP_ENABLED is off) that books the selection held by the same
 * `guest_token` + `booking_session_id` cookies the public step-by-step routes use. The body names
 * no resource: see `PatientBookingService`.
 *
 * Same throttle as the anonymous confirm (10/min per client).
 */
@ApiTags('Patient bookings (ZiyaraBooking)')
@Controller('patient')
export class PatientBookingController {
  constructor(
    private readonly sessions: PublicBookingSessionService,
    private readonly bookings: PatientBookingService,
    private readonly rebooks: RebookService,
    private readonly attribution: AttributionService,
    private readonly chatPatients: ChatPatientService,
  ) {}

  /**
   * Ties this browser's assistant chat to the signed-in account, so a booking made in the chat
   * carries the account's verified mobile number without asking for it. The conversation is
   * resolved exactly as `POST /public/booking/session` does (own guest only); the account comes
   * from the session cookie, never from the body.
   */
  @ApiOperation({ summary: 'Use the signed-in account in the assistant chat' })
  @PatientRoute()
  @Throttle(PUBLIC_AVAILABILITY_THROTTLE)
  @Post('bookings/chat-session')
  @HttpCode(HttpStatus.OK)
  async chatSession(
    @CurrentPatient() me: PatientPrincipal,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
    @Body() dto?: BookingSessionDto,
  ) {
    const { conversationId, principal } = await this.sessions.resolve(
      req,
      res,
      { adoptConversationId: dto?.conversationId },
    );
    await this.chatPatients.bind(principal.tenantId, conversationId, me);
    return { conversationId, guestId: principal.id };
  }

  @ApiOperation({
    summary: 'Confirm the current booking selection as the signed-in patient',
  })
  @PatientRoute()
  @Throttle(PUBLIC_BOOKING_CONFIRM_THROTTLE)
  @Post('bookings/confirm')
  @HttpCode(HttpStatus.OK)
  async confirm(
    @CurrentPatient() me: PatientPrincipal,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
    @Body() dto: PatientConfirmBookingDto,
  ) {
    const session = await this.sessions.resolve(req, res);
    const booking = await this.bookings.confirm(me, session, dto);
    // Spec 022 (T075): tie the booking to the campaign visit in `zb_attr`, if any. Never fails it.
    await this.attribution.recordBooking(
      (req.cookies as Record<string, string> | undefined)?.[ATTRIBUTION_COOKIE],
      booking.appointmentId,
      'PATIENT',
    );
    return booking;
  }

  /**
   * T070 — start a new booking from a past visit (contracts/public-booking-v2.md §4). Writes a
   * fresh selection (clinic, branch, services, doctor or any) into this browser's booking
   * session; time, price and notes are never copied. 409 `NOT_REBOOKABLE` names what stopped it.
   */
  @ApiOperation({ summary: 'Book a past visit again (fresh selection only)' })
  @PatientRoute()
  @Throttle(PATIENT_PORTAL_CHANGE_THROTTLE)
  @Post('appointments/:id/rebook')
  @HttpCode(HttpStatus.OK)
  async rebook(
    @CurrentPatient() me: PatientPrincipal,
    @Param('id') id: string,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    const session = await this.sessions.resolve(req, res);
    return this.rebooks.rebook(me, session, id);
  }
}
