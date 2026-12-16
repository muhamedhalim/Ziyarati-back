import {
  Body,
  Controller,
  Get,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import {
  ApiBadRequestResponse,
  ApiBearerAuth,
  ApiConflictResponse,
  ApiCreatedResponse,
  ApiForbiddenResponse,
  ApiNotFoundResponse,
  ApiOkResponse,
  ApiOperation,
  ApiParam,
  ApiTags,
  ApiUnauthorizedResponse,
  ApiUnprocessableEntityResponse,
} from '@nestjs/swagger';

import { StaffCommissionService } from './staff-commission.service';
import { StaffRatingService } from './staff-rating.service';

import { RequireActiveSubscription } from '../entitlements/decorators/require-active-subscription.decorator';
import { CreateCommissionDto } from './dto/create-commission.dto';
import { CommissionSummaryQueryDto } from './dto/commission-summary.query.dto';
import { CreateStaffRatingDto } from './dto/create-staff-rating.dto';

import { CurrentUser } from '../auth/decorators/current-user.decorator';
import type { AuthenticatedUser } from '../auth/interfaces/authenticated-user.interface';
import { RequirePermissions } from '../auth/decorators/permissions.decorator';
import { PermissionsGuard } from '../auth/guards/permissions.guard';
import { PERMISSION } from '../../rbac/rbac.constants';
import { TenantContextService } from '../../core/tenant-context/tenant-context.service';
import { ActiveTenantGuard } from '../../core/tenant-context/active-tenant.guard';
import { RequireFeature } from '../entitlements/decorators/require-feature.decorator';
import { FeatureKey } from '../entitlements/feature-registry';
import {
  S_ERROR,
  S_COMMISSION,
  S_COMMISSION_SUMMARY,
  S_RATING_LIST,
} from './staff-api.schemas';

/**
 * A staff member's commission rules, commission summary and ratings
 * (`/staff/:id/commissions`, `/staff/:id/ratings`).
 */
@ApiTags('Staff')
@ApiBearerAuth('JWT-auth')
@RequireFeature(FeatureKey.STAFF)
@Controller('staff')
@UseGuards(PermissionsGuard, ActiveTenantGuard)
@RequireActiveSubscription()
export class StaffPerformanceController {
  constructor(
    private readonly commissions: StaffCommissionService,
    private readonly ratings: StaffRatingService,
    private readonly ctx: TenantContextService,
  ) {}

  // ─────────────────────────── Commissions ───────────────────────────────── //

  @ApiOperation({
    summary: 'Create a commission rule for a staff member',
    description: `
**Protected — requires \`staff.manage\`. Clinic must be active.**

Defines a commission rule (\`PERCENT\` of service price, or \`FIXED\` amount).
Optionally service-specific via \`serviceId\`; otherwise it is the staff
member's default rule.

**Who can call this:** Owner, Manager (\`staff.manage\`).
    `.trim(),
  })
  @ApiParam({
    name: 'id',
    description: 'Staff profile UUID',
    type: 'string',
    format: 'uuid',
  })
  @ApiCreatedResponse({
    description: 'Commission rule created.',
    schema: S_COMMISSION,
  })
  @ApiBadRequestResponse({ description: 'Validation failed.', schema: S_ERROR })
  @ApiUnauthorizedResponse({
    description: 'Missing or invalid access token.',
    schema: S_ERROR,
  })
  @ApiForbiddenResponse({
    description: 'Caller lacks `staff.manage`, or clinic inactive.',
    schema: S_ERROR,
  })
  @ApiNotFoundResponse({
    description: 'Staff member not found.',
    schema: S_ERROR,
  })
  @Post(':id/commissions')
  @RequirePermissions(PERMISSION.STAFF_MANAGE)
  createCommission(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: CreateCommissionDto,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.commissions.create(
      this.ctx.requireTenantId(),
      id,
      dto,
      user?.id ?? null,
    );
  }

  @ApiOperation({
    summary: "List a staff member's commission rules",
    description: `**Protected — requires \`staff.commission.read\`. Clinic must be active.** Returns the configured commission rules.`,
  })
  @ApiParam({
    name: 'id',
    description: 'Staff profile UUID',
    type: 'string',
    format: 'uuid',
  })
  @ApiOkResponse({
    description: 'Commission rules.',
    schema: { type: 'array', items: S_COMMISSION },
  })
  @ApiUnauthorizedResponse({
    description: 'Missing or invalid access token.',
    schema: S_ERROR,
  })
  @ApiForbiddenResponse({
    description: 'Caller lacks `staff.commission.read`, or clinic inactive.',
    schema: S_ERROR,
  })
  @ApiNotFoundResponse({
    description: 'Staff member not found.',
    schema: S_ERROR,
  })
  @Get(':id/commissions')
  @RequirePermissions(PERMISSION.STAFF_COMMISSION_READ)
  listCommissions(@Param('id', ParseUUIDPipe) id: string) {
    return this.commissions.list(this.ctx.requireTenantId(), id);
  }

  @ApiOperation({
    summary: "Get a staff member's commission summary (report)",
    description: `
**Protected — requires \`staff.commission.read\`. Clinic must be active.**

Computes earned commission over a date range by walking the staff member's
**completed** appointments and applying the matching rule (service-specific,
falling back to the default). Returns totals + a per-service breakdown.
Defaults to the current month when \`from\`/\`to\` are omitted.

**Who can call this:** Owner, Manager (\`staff.commission.read\`).
    `.trim(),
  })
  @ApiParam({
    name: 'id',
    description: 'Staff profile UUID',
    type: 'string',
    format: 'uuid',
  })
  @ApiOkResponse({
    description: 'Aggregated commission report.',
    schema: S_COMMISSION_SUMMARY,
  })
  @ApiBadRequestResponse({
    description: 'Invalid date range.',
    schema: S_ERROR,
  })
  @ApiUnauthorizedResponse({
    description: 'Missing or invalid access token.',
    schema: S_ERROR,
  })
  @ApiForbiddenResponse({
    description: 'Caller lacks `staff.commission.read`, or clinic inactive.',
    schema: S_ERROR,
  })
  @ApiNotFoundResponse({
    description: 'Staff member not found.',
    schema: S_ERROR,
  })
  @Get(':id/commissions/summary')
  @RequirePermissions(PERMISSION.STAFF_COMMISSION_READ)
  commissionSummary(
    @Param('id', ParseUUIDPipe) id: string,
    @Query() query: CommissionSummaryQueryDto,
  ) {
    return this.commissions.summary(this.ctx.requireTenantId(), id, query);
  }

  // ───────────────────────────── Ratings ─────────────────────────────────── //

  @ApiOperation({
    summary: 'Record a rating for a staff member',
    description: `
**Protected — requires \`staff.manage\`. Clinic must be active.**

Records a 1–5 rating tied to a **completed** appointment that was handled by
this staff member. The customer is derived from the appointment.

**Business rules / failures**
- Appointment must exist in the clinic (404).
- Appointment must belong to this staff member (422).
- Appointment must be \`COMPLETED\` (422).
- One rating per (staff, appointment) — duplicates rejected (409).

**Who can call this:** Owner, Manager, or system feedback jobs (\`staff.manage\`).
    `.trim(),
  })
  @ApiParam({
    name: 'id',
    description: 'Staff profile UUID',
    type: 'string',
    format: 'uuid',
  })
  @ApiCreatedResponse({ description: 'Rating recorded.' })
  @ApiBadRequestResponse({
    description: 'Validation failed (rating 1–5).',
    schema: S_ERROR,
  })
  @ApiUnauthorizedResponse({
    description: 'Missing or invalid access token.',
    schema: S_ERROR,
  })
  @ApiForbiddenResponse({
    description: 'Caller lacks `staff.manage`, or clinic inactive.',
    schema: S_ERROR,
  })
  @ApiNotFoundResponse({
    description: 'Staff member or appointment not found.',
    schema: S_ERROR,
  })
  @ApiConflictResponse({
    description: 'This appointment was already rated for this staff member.',
    schema: S_ERROR,
  })
  @ApiUnprocessableEntityResponse({
    description:
      'Appointment is not completed or not handled by this staff member.',
    schema: S_ERROR,
  })
  @Post(':id/ratings')
  @RequirePermissions(PERMISSION.STAFF_MANAGE)
  createRating(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: CreateStaffRatingDto,
  ) {
    return this.ratings.create(this.ctx.requireTenantId(), id, dto);
  }

  @ApiOperation({
    summary: "Get a staff member's ratings (with average)",
    description: `**Protected — requires \`staff.rating.read\`. Clinic must be active.** Returns the rating list plus count and average.`,
  })
  @ApiParam({
    name: 'id',
    description: 'Staff profile UUID',
    type: 'string',
    format: 'uuid',
  })
  @ApiOkResponse({
    description: 'Ratings with aggregate.',
    schema: S_RATING_LIST,
  })
  @ApiUnauthorizedResponse({
    description: 'Missing or invalid access token.',
    schema: S_ERROR,
  })
  @ApiForbiddenResponse({
    description: 'Caller lacks `staff.rating.read`, or clinic inactive.',
    schema: S_ERROR,
  })
  @ApiNotFoundResponse({
    description: 'Staff member not found.',
    schema: S_ERROR,
  })
  @Get(':id/ratings')
  @RequirePermissions(PERMISSION.STAFF_RATING_READ)
  listRatings(@Param('id', ParseUUIDPipe) id: string) {
    return this.ratings.list(this.ctx.requireTenantId(), id);
  }
}
