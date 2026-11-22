import { Body, Controller, Get, Put, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';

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
import { UpdateFinanceSettingsDto } from '../treasury/dto/treasury.dto';
import { FinanceSettingsService } from './finance-settings.service';

/** Finance settings (spec 018 §6): readable by any financial role, changed by `finance.settings.manage`. */
@ApiTags('Finance settings')
@ApiBearerAuth('JWT-auth')
@RequireFeature(FeatureKey.PAYMENTS)
@Controller('finance/settings')
@UseGuards(PermissionsGuard, ActiveTenantGuard)
@RequireActiveSubscription()
export class FinanceSettingsController {
  constructor(
    private readonly ctx: TenantContextService,
    private readonly settings: FinanceSettingsService,
  ) {}

  @ApiOperation({ summary: 'Finance settings' })
  @Get()
  @RequireAnyPermission(
    PERMISSION.TREASURY_READ,
    PERMISSION.PAYMENTS_READ,
    PERMISSION.INVOICES_READ,
    PERMISSION.FINANCE_ANALYTICS_READ,
    PERMISSION.FINANCE_SETTINGS_MANAGE,
  )
  get() {
    return this.settings.get(this.ctx.requireTenantId());
  }

  @ApiOperation({
    summary: 'Update the receptionist expense limit / default bank account',
  })
  @Put()
  @RequirePermissions(PERMISSION.FINANCE_SETTINGS_MANAGE)
  update(
    @Body() dto: UpdateFinanceSettingsDto,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.settings.update(
      this.ctx.requireTenantId(),
      dto,
      user?.id ?? null,
    );
  }
}
