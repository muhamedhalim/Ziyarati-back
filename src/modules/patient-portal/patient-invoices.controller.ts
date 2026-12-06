import { Controller, Get, Param, Query, Res } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import type { Response } from 'express';

import { PatientRoute } from '../auth/decorators/patient-route.decorator';
import { CurrentPatient } from '../patient-auth/decorators/current-patient.decorator';
import type { PatientPrincipal } from '../patient-auth/patient-auth.constants';
import { PATIENT_PORTAL_READ_THROTTLE } from './patient-portal.throttle';
import { PatientInvoicesService } from './patient-invoices.service';

/**
 * Spec 022 (T055) — `/patient/invoices` (contracts/patient-portal-api.md §Invoices). Documents
 * answer 202 `RENDERING` until the clinic's renderer has them, then a short-lived signed URL.
 */
@ApiTags('Patient invoices (ZiyaraBooking)')
@Controller('patient/invoices')
export class PatientInvoicesController {
  constructor(private readonly invoices: PatientInvoicesService) {}

  @ApiOperation({ summary: 'My invoices, newest first' })
  @PatientRoute()
  @Throttle(PATIENT_PORTAL_READ_THROTTLE)
  @Get()
  list(
    @CurrentPatient() me: PatientPrincipal,
    @Query('cursor') cursor?: string,
    @Query('limit') limit?: string,
  ) {
    return this.invoices.list(me, {
      cursor,
      limit: limit ? Number(limit) : undefined,
    });
  }

  @ApiOperation({ summary: 'The invoice document (A4 PDF)' })
  @PatientRoute()
  @Throttle(PATIENT_PORTAL_READ_THROTTLE)
  @Get(':id/document')
  document(
    @CurrentPatient() me: PatientPrincipal,
    @Param('id') id: string,
    @Res({ passthrough: true }) res: Response,
  ) {
    return this.answer(this.invoices.document(me, id, 'a4'), res);
  }

  @ApiOperation({ summary: 'The receipt (80 mm PDF)' })
  @PatientRoute()
  @Throttle(PATIENT_PORTAL_READ_THROTTLE)
  @Get(':id/receipt')
  receipt(
    @CurrentPatient() me: PatientPrincipal,
    @Param('id') id: string,
    @Res({ passthrough: true }) res: Response,
  ) {
    return this.answer(this.invoices.document(me, id, 'receipt'), res);
  }

  private async answer(
    pending: ReturnType<PatientInvoicesService['document']>,
    res: Response,
  ) {
    const result = await pending;
    if (result.status === 'RENDERING') res.status(202);
    return result;
  }
}
