import {
  Body,
  Controller,
  Get,
  Param,
  Patch,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';

import { TenantContextService } from '../../core/tenant-context/tenant-context.service';
import { PERMISSION } from '../../rbac/rbac.constants';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { RequirePermissions } from '../auth/decorators/permissions.decorator';
import { PermissionsGuard } from '../auth/guards/permissions.guard';
import { NoEntitlementRequired } from '../subscription-billing/decorators/no-entitlement-required.decorator';
import { RequireActiveSubscription } from '../subscription-billing/decorators/require-active-subscription.decorator';
import { FeatureKey } from '../subscription-billing/feature-registry';
import { AttributionReportService } from './attribution-report.service';
import {
  AttributionReportQueryDto,
  CreateTrackingLinkDto,
  ListTrackingLinksQueryDto,
  UpdateTrackingLinkDto,
} from './dto/attribution.dto';
import { TrackingLinksService } from './tracking-links.service';

/**
 * Spec 022 (T075) — a clinic's campaign tracking links and their report. Always the caller's
 * clinic; no tenant id is accepted. Reading needs `marketing.links.read`, changing
 * `marketing.links.manage`.
 */
@ApiTags('Marketing — tracking links')
@ApiBearerAuth('JWT-auth')
@RequireActiveSubscription()
@NoEntitlementRequired(FeatureKey.CORE_WORKSPACE)
@Controller('marketing/tracking-links')
@UseGuards(PermissionsGuard)
export class TrackingLinksController {
  constructor(
    private readonly links: TrackingLinksService,
    private readonly reports: AttributionReportService,
    private readonly ctx: TenantContextService,
  ) {}

  @ApiOperation({
    summary: 'My tracking links, with 30-day visit and booking counts',
  })
  @RequirePermissions(PERMISSION.MARKETING_LINKS_READ)
  @Get()
  list(@Query() query: ListTrackingLinksQueryDto) {
    return this.links.list(this.ctx.requireTenantId(), query);
  }

  // Declared before `:id` routes so "report" is never read as an id.
  @ApiOperation({
    summary: 'Visits, bookings and completed visits from campaigns, grouped',
  })
  @RequirePermissions(PERMISSION.MARKETING_LINKS_READ)
  @Get('report')
  report(@Query() query: AttributionReportQueryDto) {
    return this.reports.clinicReport(this.ctx.requireTenantId(), query);
  }

  @ApiOperation({ summary: 'Create a tracking link' })
  @RequirePermissions(PERMISSION.MARKETING_LINKS_MANAGE)
  @Post()
  create(
    @CurrentUser('id') userId: string,
    @Body() dto: CreateTrackingLinkDto,
  ) {
    return this.links.create(this.ctx.requireTenantId(), userId ?? null, dto);
  }

  @ApiOperation({
    summary: 'Switch a link on or off, or rename its campaign or content',
  })
  @RequirePermissions(PERMISSION.MARKETING_LINKS_MANAGE)
  @Patch(':id')
  update(@Param('id') id: string, @Body() dto: UpdateTrackingLinkDto) {
    return this.links.update(this.ctx.requireTenantId(), id, dto);
  }
}
