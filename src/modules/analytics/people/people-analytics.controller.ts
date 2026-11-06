import { Controller, Get, Query, UseGuards } from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiForbiddenResponse,
  ApiOkResponse,
  ApiOperation,
  ApiTags,
  ApiUnauthorizedResponse,
} from '@nestjs/swagger';

import { CurrentUser } from '../../auth/decorators/current-user.decorator';
import { RequireAnyPermission } from '../../auth/decorators/require-any-permission.decorator';
import { PermissionsGuard } from '../../auth/guards/permissions.guard';
import type { AuthenticatedUser } from '../../auth/interfaces/authenticated-user.interface';
import { PERMISSION } from '../../../rbac/rbac.constants';
import { TenantContextService } from '../../../core/tenant-context/tenant-context.service';
import { ActiveTenantGuard } from '../../../core/tenant-context/active-tenant.guard';
import { RequireActiveSubscription } from '../../subscription-billing/decorators/require-active-subscription.decorator';
import { RequireFeature } from '../../subscription-billing/decorators/require-feature.decorator';
import { FeatureKey } from '../../subscription-billing/feature-registry';
import { PrivateCache } from '../../../common/http/private-cache.decorator';
import { ANALYTICS_MAX_AGE_SECONDS } from '../advanced-analytics.controller';
import { QueryAdvancedAnalyticsDto } from '../dto/query-advanced-analytics.dto';
import { PeopleAnalyticsService } from './people-analytics.service';

const S_ERROR = {
  type: 'object',
  properties: {
    statusCode: { type: 'number' },
    errorCode: { type: 'string' },
    message: { type: 'string' },
    requestId: { type: 'string', format: 'uuid' },
    timestamp: { type: 'string', format: 'date-time' },
  },
};

const FORBIDDEN = {
  description:
    'Caller lacks `analytics.dashboard.read`/`analytics.reports.read`, holds only the latter for a DIFFERENT branch, or the clinic is not active.',
  schema: S_ERROR,
};

/**
 * Staff and customer analytics for the Advanced tab of `/app/analytics`. Same
 * gate as every other advanced-analytics route (either analytics slug; which
 * one the caller holds decides clinic-wide vs. own-branch — FR-A016), same
 * `{ range, scope, currency, timezone, generatedAt }` envelope, same 30 s
 * private browser cache.
 */
@ApiTags('Analytics Advanced')
@ApiBearerAuth('JWT-auth')
@RequireFeature(FeatureKey.ANALYTICS)
@Controller('analytics')
@UseGuards(PermissionsGuard, ActiveTenantGuard)
@RequireActiveSubscription()
export class PeopleAnalyticsController {
  constructor(
    private readonly people: PeopleAnalyticsService,
    private readonly ctx: TenantContextService,
  ) {}

  @ApiOperation({
    summary: 'Staff overview',
    description:
      '**Protected — `analytics.dashboard.read` or `analytics.reports.read`. Clinic active.** Active staff count and their distribution by role, plus per-staff appointments, clients, revenue, rating and (only with `audit.read`) activity counts for the period. A branch-restricted caller is pinned to their own branch.',
  })
  @ApiOkResponse({ description: 'Staff overview.' })
  @ApiUnauthorizedResponse({
    description: 'Missing or invalid access token.',
    schema: S_ERROR,
  })
  @ApiForbiddenResponse(FORBIDDEN)
  @Get('staff/overview')
  @PrivateCache(ANALYTICS_MAX_AGE_SECONDS)
  @RequireAnyPermission(
    PERMISSION.ANALYTICS_DASHBOARD_READ,
    PERMISSION.ANALYTICS_REPORTS_READ,
  )
  staffOverview(
    @Query() dto: QueryAdvancedAnalyticsDto,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.people.staffOverview(this.ctx.requireTenantId(), user, dto);
  }

  @ApiOperation({
    summary: 'Customer overview',
    description:
      '**Protected — `analytics.dashboard.read` or `analytics.reports.read`. Clinic active.** Total, new, active and engaged customers for the period against the immediately preceding equal-length period, booking rates and the tag distribution. Customers have no branch, so for a branch-pinned view the clinic-wide figures (total, new, tags) are `null` and only booking/message-derived figures are returned.',
  })
  @ApiOkResponse({ description: 'Customer overview.' })
  @ApiUnauthorizedResponse({
    description: 'Missing or invalid access token.',
    schema: S_ERROR,
  })
  @ApiForbiddenResponse(FORBIDDEN)
  @Get('customers/overview')
  @PrivateCache(ANALYTICS_MAX_AGE_SECONDS)
  @RequireAnyPermission(
    PERMISSION.ANALYTICS_DASHBOARD_READ,
    PERMISSION.ANALYTICS_REPORTS_READ,
  )
  customersOverview(
    @Query() dto: QueryAdvancedAnalyticsDto,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.people.customersOverview(this.ctx.requireTenantId(), user, dto);
  }
}
