import { Controller, Get, Param } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { DataSource } from 'typeorm';

import { AppError, ErrorCode } from '../../common/errors';
import { toE164 } from '../../common/utils/phone.util';
import { PatientActionPurpose } from '../../entities/enums';
import { Public } from '../auth/decorators/public.decorator';
import { maskE164 } from '../patient-auth/otp/otp.crypto';
import { PatientActionLinkService } from './patient-action-link.service';
import { PATIENT_ACTION_LINK_RESOLVE_THROTTLE } from './patient-action.constants';

/**
 * Spec 022 (T064, contracts/reviews.md §Review deep link) — what a review link is about, for the
 * ZiyaraBooking review page. It only describes the visit; it is not consumed and it authorises
 * nothing: writing the review needs a patient session whose own links reach this appointment
 * (`POST /patient/appointments/:id/review`), so a forwarded link is useless without the phone.
 *
 * Every invalid case (unknown, expired, consumed, another purpose) is the same 404.
 */
@ApiTags('Public — review link')
@Controller('public/reviews/link')
export class ReviewLinkController {
  constructor(
    private readonly links: PatientActionLinkService,
    @InjectDataSource() private readonly dataSource: DataSource,
  ) {}

  @ApiOperation({ summary: 'Describe the visit a review link is for' })
  @Public()
  @Throttle(PATIENT_ACTION_LINK_RESOLVE_THROTTLE)
  @Get(':token')
  async resolve(@Param('token') token: string) {
    const link =
      typeof token === 'string' && token.length <= 128
        ? await this.links.resolve(token)
        : null;
    if (!link || link.purpose !== PatientActionPurpose.REVIEW) {
      throw new AppError(ErrorCode.NOT_FOUND, { message: 'Link not found' });
    }
    const appointment = link.appointment;
    const [customer]: Array<{ phone: string | null }> =
      await this.dataSource.query(
        `SELECT c."phone" FROM "appointments" a JOIN "customers" c ON c."id" = a."customerId"
        WHERE a."id" = $1 AND a."tenantId" = $2`,
        [appointment.id, link.tenant.id],
      );
    const e164 = customer?.phone ? toE164(customer.phone) : null;
    return {
      appointmentId: appointment.id,
      clinicName: link.tenant.name,
      clinicSlug: link.tenant.slug ?? null,
      doctorName: appointment.staff?.user?.full_name ?? null,
      serviceNames: (appointment.services ?? [])
        .map((s) => s.service?.name)
        .filter((n): n is string => !!n),
      completedAt:
        (appointment.completed_at ?? appointment.end_at)?.toISOString?.() ??
        null,
      phoneMasked: e164 ? maskE164(e164) : null,
    };
  }
}
