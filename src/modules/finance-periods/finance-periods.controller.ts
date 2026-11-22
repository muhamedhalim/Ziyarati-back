import {
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  HttpStatus,
  Param,
  Post,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';

import { requireIdempotencyKey } from '../../common/http/idempotency-key';
import { ActiveTenantGuard } from '../../core/tenant-context/active-tenant.guard';
import { TenantContextService } from '../../core/tenant-context/tenant-context.service';
import { PERMISSION } from '../../rbac/rbac.constants';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { RequireAnyPermission } from '../auth/decorators/require-any-permission.decorator';
import { RequirePermissions } from '../auth/decorators/permissions.decorator';
import { PermissionsGuard } from '../auth/guards/permissions.guard';
import type { AuthenticatedUser } from '../auth/interfaces/authenticated-user.interface';
import { RequireActiveSubscription } from '../subscription-billing/decorators/require-active-subscription.decorator';
import { RequireFeature } from '../subscription-billing/decorators/require-feature.decorator';
import { FeatureKey } from '../subscription-billing/feature-registry';
import { PeriodParamDto, ReopenPeriodDto } from './dto/finance-periods.dto';
import { FinancePeriodsService } from './finance-periods.service';

/**
 * Month close (spec 018, contracts/api.md §6, tasks T111). Tenant from context only.
 * Close and reopen are Owner-only (`finance.period.close`) and require the
 * `Idempotency-Key` header; a retry of a close that already committed is a clean
 * 409 `ALREADY_CLOSED`, never a second close.
 */
@ApiTags('Finance periods')
@ApiBearerAuth('JWT-auth')
@RequireFeature(FeatureKey.PAYMENTS)
@Controller('finance/periods')
@UseGuards(PermissionsGuard, ActiveTenantGuard)
@RequireActiveSubscription()
export class FinancePeriodsController {
  constructor(
    private readonly ctx: TenantContextService,
    private readonly periods: FinancePeriodsService,
  ) {}

  @ApiOperation({ summary: 'Status of every tracked month' })
  @Get()
  @RequireAnyPermission(
    PERMISSION.FINANCE_ANALYTICS_READ,
    PERMISSION.FINANCE_PERIOD_CLOSE,
  )
  list() {
    return this.periods.list(this.ctx.requireTenantId());
  }

  @ApiOperation({ summary: 'The stored snapshot of a closed month' })
  @Get(':period/snapshot')
  @RequirePermissions(PERMISSION.FINANCE_ANALYTICS_READ)
  snapshot(
    @Param() params: PeriodParamDto,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.periods.snapshot(
      this.ctx.requireTenantId(),
      params.period,
      user,
    );
  }

  @ApiOperation({
    summary: 'Close a finished month (posts the prorated periodic/minimum entries)',
  })
  @Post(':period/close')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(PERMISSION.FINANCE_PERIOD_CLOSE)
  close(
    @Param() params: PeriodParamDto,
    @Headers('idempotency-key') key: string | undefined,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    requireIdempotencyKey(key);
    return this.periods.close(
      this.ctx.requireTenantId(),
      params.period,
      user?.id ?? null,
    );
  }

  @ApiOperation({ summary: 'Reopen the latest closed month, with a reason' })
  @Post(':period/reopen')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(PERMISSION.FINANCE_PERIOD_CLOSE)
  reopen(
    @Param() params: PeriodParamDto,
    @Body() dto: ReopenPeriodDto,
    @Headers('idempotency-key') key: string | undefined,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    requireIdempotencyKey(key);
    return this.periods.reopen(
      this.ctx.requireTenantId(),
      params.period,
      dto.reason,
      user?.id ?? null,
    );
  }
}
