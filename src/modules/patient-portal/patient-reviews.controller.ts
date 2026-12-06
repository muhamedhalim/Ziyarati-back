import {
  Body,
  Controller,
  Delete,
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
import { MyReviewsQueryDto, SubmitReviewDto } from './dto/reviews.dto';
import { PatientReviewsService } from './patient-reviews.service';
import {
  PATIENT_PORTAL_CHANGE_THROTTLE,
  PATIENT_PORTAL_READ_THROTTLE,
  PATIENT_REVIEW_SUBMIT_THROTTLE,
} from './patient-portal.throttle';

/**
 * Spec 022 (T061) — the patient's verified reviews (contracts/reviews.md §Patient submit, and the
 * "my reviews" list carried over from T056).
 */
@ApiTags('Patient reviews (ZiyaraBooking)')
@Controller('patient')
export class PatientReviewsController {
  constructor(private readonly reviews: PatientReviewsService) {}

  @ApiOperation({
    summary: 'Review a completed visit (mine or a family member’s)',
  })
  @PatientRoute()
  @Throttle(PATIENT_REVIEW_SUBMIT_THROTTLE)
  @Post('appointments/:id/review')
  @HttpCode(HttpStatus.CREATED)
  submit(
    @CurrentPatient() me: PatientPrincipal,
    @Param('id') id: string,
    @Body() dto: SubmitReviewDto,
  ) {
    return this.reviews.submit(me, id, dto);
  }

  @ApiOperation({ summary: 'My reviews, newest first' })
  @PatientRoute()
  @Throttle(PATIENT_PORTAL_READ_THROTTLE)
  @Get('reviews')
  list(
    @CurrentPatient() me: PatientPrincipal,
    @Query() query: MyReviewsQueryDto,
  ) {
    return this.reviews.listMine(me, query);
  }

  @ApiOperation({ summary: 'Withdraw one of my reviews' })
  @PatientRoute()
  @Throttle(PATIENT_PORTAL_CHANGE_THROTTLE)
  @Delete('reviews/:id')
  @HttpCode(HttpStatus.NO_CONTENT)
  async withdraw(
    @CurrentPatient() me: PatientPrincipal,
    @Param('id') id: string,
  ): Promise<void> {
    await this.reviews.withdraw(me, id);
  }
}
