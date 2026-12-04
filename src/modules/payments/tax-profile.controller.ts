import { Body, Controller, Get, Put, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';

import { CurrentUser } from '../auth/decorators/current-user.decorator';
import type { AuthenticatedUser } from '../auth/interfaces/authenticated-user.interface';
import { RequirePermissions } from '../auth/decorators/permissions.decorator';
import { PermissionsGuard } from '../auth/guards/permissions.guard';
import { PERMISSION } from '../../rbac/rbac.constants';
import { TenantContextService } from '../../core/tenant-context/tenant-context.service';
import { ActiveTenantGuard } from '../../core/tenant-context/active-tenant.guard';
import { RequireActiveSubscription } from '../subscription-billing/decorators/require-active-subscription.decorator';
import { RequireFeature } from '../subscription-billing/decorators/require-feature.decorator';
import { FeatureKey } from '../subscription-billing/feature-registry';

import { TaxProfileService } from './tax-profile.service';
import { UpdateTaxProfileDto } from './dto/update-tax-profile.dto';

/** The clinic's own tax identity (spec 021). The tenant comes from the context, never the body. */
@ApiTags('Tax profile')
@ApiBearerAuth('JWT-auth')
@RequireFeature(FeatureKey.PAYMENTS)
@Controller('tenant-tax-profile')
@UseGuards(PermissionsGuard, ActiveTenantGuard)
@RequireActiveSubscription()
export class TaxProfileController {
  constructor(
    private readonly profiles: TaxProfileService,
    private readonly ctx: TenantContextService,
  ) {}

  @ApiOperation({ summary: 'Read the tax profile (`zatca.read`)' })
  @Get()
  @RequirePermissions(PERMISSION.ZATCA_READ)
  get() {
    return this.profiles.get(this.ctx.requireTenantId());
  }

  @ApiOperation({ summary: 'Save the tax profile (`zatca.manage`)' })
  @Put()
  @RequirePermissions(PERMISSION.ZATCA_MANAGE)
  update(
    @Body() dto: UpdateTaxProfileDto,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.profiles.update(this.ctx.requireTenantId(), dto, user.id);
  }
}
