import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Post,
  Query,
  Req,
  Res,
  UseInterceptors,
} from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import type { Request, Response } from 'express';

import { AppError, ErrorCode } from '../../common/errors';
import { ATTRIBUTION_COOKIE } from '../attribution/attribution.constants';
import { AttributionService } from '../attribution/attribution.service';
import { sessionForClient } from '../ai-orchestrator/ai-channel.constants';

import { Public } from '../auth/decorators/public.decorator';
import { SkipCsrf } from '../auth/decorators/skip-csrf.decorator';

import { PublicDiscoveryFreshnessInterceptor } from '../public-discovery/public-discovery-freshness.interceptor';

import { PublicBookingFlowService } from './public-booking-flow.service';
import { PublicBookingSessionService } from './public-booking-session.service';
import {
  BookingSessionDto,
  ConfirmBookingDto,
  PublicBookingAvailabilityQueryDto,
  PublicBookingListQueryDto,
  PublicBookingServicesQueryDto,
  SelectBranchDto,
  SelectClinicDto,
  SelectDoctorDto,
  SelectServiceDto,
  SelectSlotDto,
} from './dto/public-booking.dto';
import {
  PUBLIC_AVAILABILITY_THROTTLE,
  PUBLIC_BOOKING_CONFIRM_THROTTLE,
} from './public-booking.throttle';

/**
 * Spec 014 (Clinic Platform Completion) — T068 (S4). The deterministic
 * step-by-step counterpart to the AI conversational public booking flow —
 * `contracts/public-surfaces.md` §B's 11 routes. Every route is `@Public()`;
 * no route accepts a tenant, branch, service, staff or appointment
 * identifier as an AUTHORIZATION input — selections are read back from the
 * server-owned session (`PublicBookingContextService`), never trusted from
 * the caller.
 *
 * T026A entitlement decision: PLATFORM_AND_PUBLIC_SURFACES (no tenant
 * principal exists to gate a feature against) — see
 * `controller-entitlement-coverage.spec.ts`.
 */
@ApiTags('Public — Booking')
@UseInterceptors(PublicDiscoveryFreshnessInterceptor)
@Controller('public/booking')
export class PublicBookingController {
  constructor(
    private readonly sessions: PublicBookingSessionService,
    private readonly flow: PublicBookingFlowService,
    private readonly attribution: AttributionService,
  ) {}

  @Public()
  @SkipCsrf()
  @Throttle(PUBLIC_AVAILABILITY_THROTTLE)
  @Post('session')
  @HttpCode(HttpStatus.OK)
  async session(
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
    @Body() dto?: BookingSessionDto,
  ) {
    const { conversationId, principal } = await this.sessions.resolve(
      req,
      res,
      {
        adoptConversationId: dto?.conversationId,
        fresh: dto?.fresh === true,
      },
    );
    const session = await this.flow.getSelection(
      principal.tenantId,
      conversationId,
      principal,
    );
    // `conversationId` and `guestId` let the chat widget resume the SAME conversation the
    // selections now live on (both are already the caller's own: the id is a conversation this
    // guest owns, the guest id is the identity `POST /public/guest/session` returns too).
    // The same conversation holds the assistant's server-only state (the patient's ID number, the
    // signed-in account), which `sessionForClient` keeps on the server.
    return {
      selection: sessionForClient(session),
      conversationId,
      guestId: principal.id,
    };
  }

  @Public()
  @Throttle(PUBLIC_AVAILABILITY_THROTTLE)
  @Get('selection')
  async selection(
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    const { conversationId, principal } = await this.sessions.resolve(req, res);
    const session = await this.flow.getSelection(
      principal.tenantId,
      conversationId,
      principal,
    );
    return { selection: sessionForClient(session) };
  }

  @Public()
  @SkipCsrf()
  @Throttle(PUBLIC_AVAILABILITY_THROTTLE)
  @Post('select/clinic')
  @HttpCode(HttpStatus.OK)
  async selectClinic(
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
    @Body() dto: SelectClinicDto,
  ) {
    const { conversationId, principal } = await this.sessions.resolve(req, res);
    await this.flow.selectClinic(
      principal.tenantId,
      conversationId,
      principal,
      dto.clinicId,
    );
    return { status: 'ok' };
  }

  @Public()
  @SkipCsrf()
  @Throttle(PUBLIC_AVAILABILITY_THROTTLE)
  @Post('select/branch')
  @HttpCode(HttpStatus.OK)
  async selectBranch(
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
    @Body() dto: SelectBranchDto,
  ) {
    const { conversationId, principal } = await this.sessions.resolve(req, res);
    await this.flow.selectBranch(
      principal.tenantId,
      conversationId,
      principal,
      dto.branchId,
    );
    return { status: 'ok' };
  }

  /** The category step: main categories holding at least one bookable service (same scope as `services`). */
  @Public()
  @Throttle(PUBLIC_AVAILABILITY_THROTTLE)
  @Get('categories')
  async categories(
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
    @Query() query?: PublicBookingListQueryDto,
  ) {
    const { conversationId, principal } = await this.sessions.resolve(req, res);
    const categories = await this.flow.listCategories(
      principal.tenantId,
      conversationId,
      principal,
      query?.scope === 'branch' ? 'branch' : 'selection',
    );
    return { categories };
  }

  @Public()
  @Throttle(PUBLIC_AVAILABILITY_THROTTLE)
  @Get('services')
  async services(
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
    @Query() query?: PublicBookingServicesQueryDto,
  ) {
    const { conversationId, principal } = await this.sessions.resolve(req, res);
    const services = await this.flow.listServices(
      principal.tenantId,
      conversationId,
      principal,
      query?.scope === 'branch' ? 'branch' : 'selection',
      query?.categoryId,
    );
    return { services };
  }

  @Public()
  @SkipCsrf()
  @Throttle(PUBLIC_AVAILABILITY_THROTTLE)
  @Post('select/service')
  @HttpCode(HttpStatus.OK)
  async selectService(
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
    @Body() dto: SelectServiceDto,
  ) {
    const { conversationId, principal } = await this.sessions.resolve(req, res);
    await this.flow.selectService(
      principal.tenantId,
      conversationId,
      principal,
      dto.serviceIds,
      dto.categoryId,
    );
    return { status: 'ok' };
  }

  @Public()
  @Throttle(PUBLIC_AVAILABILITY_THROTTLE)
  @Get('doctors')
  async doctors(
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
    @Query() query?: PublicBookingListQueryDto,
  ) {
    const { conversationId, principal } = await this.sessions.resolve(req, res);
    const doctors = await this.flow.listDoctors(
      principal.tenantId,
      conversationId,
      principal,
      query?.scope === 'branch' ? 'branch' : 'selection',
    );
    return { doctors };
  }

  @Public()
  @SkipCsrf()
  @Throttle(PUBLIC_AVAILABILITY_THROTTLE)
  @Post('select/doctor')
  @HttpCode(HttpStatus.OK)
  async selectDoctor(
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
    @Body() dto: SelectDoctorDto,
  ) {
    const { conversationId, principal } = await this.sessions.resolve(req, res);
    // Spec 022 (T040): `{ any: true }` or `{ staffId }`, never both.
    if (dto.any === true) {
      if (dto.staffId) {
        throw new AppError(ErrorCode.VALIDATION_ERROR, {
          message: 'Send either staffId or any: true, not both.',
        });
      }
      await this.flow.selectAnyDoctor(
        principal.tenantId,
        conversationId,
        principal,
      );
    } else {
      await this.flow.selectDoctor(
        principal.tenantId,
        conversationId,
        principal,
        dto.staffId!,
      );
    }
    return { status: 'ok' };
  }

  @Public()
  @Throttle(PUBLIC_AVAILABILITY_THROTTLE)
  @Get('availability')
  async availability(
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
    @Query() query: PublicBookingAvailabilityQueryDto,
  ) {
    const { conversationId, principal } = await this.sessions.resolve(req, res);
    return this.flow.availability(
      principal.tenantId,
      conversationId,
      principal,
      query.from,
      query.to,
    );
  }

  @Public()
  @SkipCsrf()
  @Throttle(PUBLIC_AVAILABILITY_THROTTLE)
  @Post('select/slot')
  @HttpCode(HttpStatus.OK)
  async selectSlot(
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
    @Body() dto: SelectSlotDto,
  ) {
    const { conversationId, principal } = await this.sessions.resolve(req, res);
    await this.flow.selectSlot(
      principal.tenantId,
      conversationId,
      principal,
      dto.startAt,
    );
    return { status: 'ok' };
  }

  @Public()
  @SkipCsrf()
  @Throttle(PUBLIC_BOOKING_CONFIRM_THROTTLE)
  @Post('confirm')
  @HttpCode(HttpStatus.OK)
  async confirm(
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
    @Body() dto: ConfirmBookingDto,
  ) {
    const { conversationId, principal } = await this.sessions.resolve(req, res);
    const booking = await this.flow.confirm(
      principal.tenantId,
      conversationId,
      principal,
      dto,
    );
    // Spec 022 (T075): tie the booking to the campaign visit in `zb_attr`, if any. Never fails it.
    await this.attribution.recordBooking(
      (req.cookies as Record<string, string> | undefined)?.[ATTRIBUTION_COOKIE],
      booking.appointmentId,
      'PUBLIC',
    );
    return booking;
  }
}
