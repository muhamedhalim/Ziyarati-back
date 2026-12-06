import { Controller, Get, Query, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';

import { ROLE } from '../../rbac/rbac.constants';
import { Roles } from '../auth/decorators/roles.decorator';
import { RolesGuard } from '../auth/guards/roles.guard';
import { AttributionReportService } from './attribution-report.service';
import { PlatformAttributionQueryDto } from './dto/attribution.dto';

/** Spec 022 (T075) — super-admin view of campaign traffic: aggregates across clinics only. */
@ApiTags('Platform — marketing attribution')
@ApiBearerAuth('JWT-auth')
@Controller('platform/marketing')
@UseGuards(RolesGuard)
@Roles(ROLE.SUPER_ADMIN)
export class PlatformAttributionController {
  constructor(private readonly reports: AttributionReportService) {}

  @ApiOperation({
    summary:
      'Top clinics and doctors by attributed bookings, and the source / medium mix',
  })
  @Get('attribution')
  report(@Query() query: PlatformAttributionQueryDto) {
    return this.reports.platformReport(query);
  }
}
