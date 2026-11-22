import { Controller, Get, Query, UseGuards } from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiForbiddenResponse,
  ApiOkResponse,
  ApiOperation,
  ApiTags,
  ApiUnauthorizedResponse,
} from '@nestjs/swagger';

import {
  FinancialAnalyticsService,
  type FinanceBreakdown,
  type FinanceCashFlow,
  type FinanceProfit,
  type FinanceSummary,
} from './financial-analytics.service';
import {
  QueryFinanceBreakdownDto,
  QueryFinanceReceivablesDto,
  QueryFinanceSummaryDto,
} from './dto/financial-analytics-query.dto';
import type { Receivables } from '../payments/invoice-queries';
import { ANALYTICS_MAX_AGE_SECONDS } from './advanced-analytics.controller';

import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { RequirePermissions } from '../auth/decorators/permissions.decorator';
import { PermissionsGuard } from '../auth/guards/permissions.guard';
import type { AuthenticatedUser } from '../auth/interfaces/authenticated-user.interface';
import { PERMISSION } from '../../rbac/rbac.constants';
import { TenantContextService } from '../../core/tenant-context/tenant-context.service';
import { ActiveTenantGuard } from '../../core/tenant-context/active-tenant.guard';
import { RequireActiveSubscription } from '../subscription-billing/decorators/require-active-subscription.decorator';
import { RequireFeature } from '../subscription-billing/decorators/require-feature.decorator';
import { FeatureKey } from '../subscription-billing/feature-registry';
import { PrivateCache } from '../../common/http/private-cache.decorator';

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

const AUTH = {
  unauthorized: {
    description: 'Missing or invalid access token.',
    schema: S_ERROR,
  },
  forbidden: {
    description:
      'Caller lacks `finance.analytics.read`, asked for a branch outside their own, or the clinic is not active.',
    schema: S_ERROR,
  },
};

/**
 * The Financial tab of `/app/analytics` (spec 018, contracts/api.md §2). Part of
 * the ANALYTICS feature (OD-7 default) and gated by its own permission,
 * `finance.analytics.read` — never `payments.read`. The tenant comes from the
 * request context; a branch-restricted caller is forced onto their own branches
 * by the service (an explicit foreign `branchId` is a 403).
 */
@ApiTags('Finance Analytics')
@ApiBearerAuth('JWT-auth')
@RequireFeature(FeatureKey.ANALYTICS)
@Controller('analytics/finance')
@UseGuards(PermissionsGuard, ActiveTenantGuard)
@RequireActiveSubscription()
export class FinancialAnalyticsController {
  constructor(
    private readonly finance: FinancialAnalyticsService,
    private readonly ctx: TenantContextService,
  ) {}

  @ApiOperation({
    summary: 'Financial summary',
    description:
      '**Protected — `finance.analytics.read`. Clinic active.** Sales (gross, discounts, net, non-visit), collections, refunds split into sales refund / collection reversal / prepayment refund, and collected revenue for the window and the period before it, with % change. Figures in a currency other than the clinic’s are excluded and disclosed (`otherCurrency`), never converted. A metric whose release slice has not shipped is `null` and listed in `pending`.',
  })
  @ApiOkResponse({ description: 'Financial summary.' })
  @ApiUnauthorizedResponse(AUTH.unauthorized)
  @ApiForbiddenResponse(AUTH.forbidden)
  @Get('summary')
  @PrivateCache(ANALYTICS_MAX_AGE_SECONDS)
  @RequirePermissions(PERMISSION.FINANCE_ANALYTICS_READ)
  summary(
    @Query() dto: QueryFinanceSummaryDto,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<FinanceSummary> {
    return this.finance.summary(this.ctx.requireTenantId(), user, dto);
  }

  @ApiOperation({
    summary: 'Financial breakdown',
    description:
      '**Protected — `finance.analytics.read`. Clinic active.** The same figures grouped by `dimension` (branch, doctor, service, channel or period). Σ `rows` + `unattributed` = `total`, exactly. Branchless records appear under `unattributed`, for clinic-wide callers only.',
  })
  @ApiOkResponse({ description: 'Financial breakdown.' })
  @ApiUnauthorizedResponse(AUTH.unauthorized)
  @ApiForbiddenResponse(AUTH.forbidden)
  @Get('breakdown')
  @PrivateCache(ANALYTICS_MAX_AGE_SECONDS)
  @RequirePermissions(PERMISSION.FINANCE_ANALYTICS_READ)
  breakdown(
    @Query() dto: QueryFinanceBreakdownDto,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<FinanceBreakdown> {
    return this.finance.breakdown(this.ctx.requireTenantId(), user, dto);
  }

  @ApiOperation({
    summary: 'Profit steps',
    description:
      '**Protected — `finance.analytics.read`. Clinic active.** Net sales − sales refunds − operating expenses (by category) − doctor compensation = operating profit. Only SALES refunds enter the steps (collection reversals and prepayment refunds do not). Compensation and the profit are `null` before compensation tracking began, never shown with a cost missing. Same figures as the summary tile.',
  })
  @ApiOkResponse({ description: 'Profit steps.' })
  @ApiUnauthorizedResponse(AUTH.unauthorized)
  @ApiForbiddenResponse(AUTH.forbidden)
  @Get('profit')
  @PrivateCache(ANALYTICS_MAX_AGE_SECONDS)
  @RequirePermissions(PERMISSION.FINANCE_ANALYTICS_READ)
  profit(
    @Query() dto: QueryFinanceSummaryDto,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<FinanceProfit> {
    return this.finance.profit(this.ctx.requireTenantId(), user, dto);
  }

  @ApiOperation({
    summary: 'Cash flow',
    description:
      '**Protected — `finance.analytics.read`. Clinic active.** Money in and out by movement category and by treasury account (opening, in, out, closing). Transfers and payout bank-in are listed on their own lines and excluded from `netCashFlow`. `tracked: false` (and a `null` net) before treasury tracking began.',
  })
  @ApiOkResponse({ description: 'Cash flow.' })
  @ApiUnauthorizedResponse(AUTH.unauthorized)
  @ApiForbiddenResponse(AUTH.forbidden)
  @Get('cash-flow')
  @PrivateCache(ANALYTICS_MAX_AGE_SECONDS)
  @RequirePermissions(PERMISSION.FINANCE_ANALYTICS_READ)
  cashFlow(
    @Query() dto: QueryFinanceSummaryDto,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<FinanceCashFlow> {
    return this.finance.cashFlow(this.ctx.requireTenantId(), user, dto);
  }

  @ApiOperation({
    summary: 'Receivables, aged',
    description:
      '**Protected — `finance.analytics.read`. Clinic active.** What patients still owe (Σ balance due of issued, non-void, non-insurance invoices) as of a clinic-local day (default now), in the four aging buckets by issue date, plus the insurance-covered total and the completed-but-not-invoiced visits. Computed by the same function as the Invoices tab; other-currency balances are disclosed, never converted.',
  })
  @ApiOkResponse({ description: 'Receivables.' })
  @ApiUnauthorizedResponse(AUTH.unauthorized)
  @ApiForbiddenResponse(AUTH.forbidden)
  @Get('receivables')
  @PrivateCache(ANALYTICS_MAX_AGE_SECONDS)
  @RequirePermissions(PERMISSION.FINANCE_ANALYTICS_READ)
  receivables(
    @Query() dto: QueryFinanceReceivablesDto,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<Receivables> {
    return this.finance.receivables(this.ctx.requireTenantId(), user, dto);
  }
}
