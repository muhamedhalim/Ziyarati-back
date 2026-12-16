import {
  Body,
  Controller,
  Get,
  HttpCode,
  Param,
  ParseUUIDPipe,
  Post,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';

import { TenantContextService } from '../../../core/tenant-context/tenant-context.service';
import { ActiveTenantGuard } from '../../../core/tenant-context/active-tenant.guard';
import { PERMISSION } from '../../../rbac/rbac.constants';
import { CurrentUser } from '../../auth/decorators/current-user.decorator';
import { RequirePermissions } from '../../auth/decorators/permissions.decorator';
import { PermissionsGuard } from '../../auth/guards/permissions.guard';
import type { AuthenticatedUser } from '../../auth/interfaces/authenticated-user.interface';
import { RequireActiveSubscription } from '../../subscription-billing/decorators/require-active-subscription.decorator';
import { RequireFeature } from '../../subscription-billing/decorators/require-feature.decorator';
import { FeatureKey } from '../../subscription-billing/feature-registry';

import { ConnectedAccountService } from './connected-account.service';
import { DeviceService } from './device.service';
import {
  RegisterZatcaDeviceDto,
  RenewZatcaDeviceDto,
  RevokeZatcaDeviceDto,
} from './dto/zatca-device.dto';
import { ZatcaStatusService } from './zatca-status.service';
import { testAwareLimit } from '../../../common/throttler/test-aware-limit';

/** Calls that reach the provider, per client per minute. */
const PROVIDER_CALL_THROTTLE = {
  default: {
    limit: testAwareLimit(6),
    ttl: 60_000,
  },
};

/**
 * E-invoicing onboarding (spec 021). The clinic comes from the context; the environment and every
 * provider identifier from stored rows.
 */
@ApiTags('E-invoicing')
@ApiBearerAuth('JWT-auth')
@RequireFeature(FeatureKey.PAYMENTS)
@Controller('zatca')
@UseGuards(PermissionsGuard, ActiveTenantGuard)
@RequireActiveSubscription()
export class ZatcaOnboardingController {
  constructor(
    private readonly accounts: ConnectedAccountService,
    private readonly devices: DeviceService,
    private readonly statuses: ZatcaStatusService,
    private readonly ctx: TenantContextService,
  ) {}

  @ApiOperation({ summary: 'Onboarding state (`zatca.read`)' })
  @Get('status')
  @RequirePermissions(PERMISSION.ZATCA_READ)
  status() {
    return this.statuses.status(this.ctx.requireTenantId());
  }

  @ApiOperation({
    summary: 'Connect the clinic to the provider (`zatca.manage`)',
  })
  @Post('connected-account')
  @HttpCode(200)
  @Throttle(PROVIDER_CALL_THROTTLE)
  @RequirePermissions(PERMISSION.ZATCA_MANAGE)
  async connect(@CurrentUser() user: AuthenticatedUser) {
    const tenantId = this.ctx.requireTenantId();
    await this.accounts.connect(tenantId, user.id);
    return this.statuses.status(tenantId);
  }

  @ApiOperation({ summary: 'List devices (`zatca.read`)' })
  @Get('devices')
  @RequirePermissions(PERMISSION.ZATCA_READ)
  list() {
    return this.devices.list(this.ctx.requireTenantId());
  }

  @ApiOperation({ summary: 'Register a device (`zatca.manage`)' })
  @Post('devices/register')
  @Throttle(PROVIDER_CALL_THROTTLE)
  @RequirePermissions(PERMISSION.ZATCA_MANAGE)
  register(
    @Body() dto: RegisterZatcaDeviceDto,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.devices.register(this.ctx.requireTenantId(), user.id, dto);
  }

  @ApiOperation({ summary: 'Renew a device certificate (`zatca.manage`)' })
  @Post('devices/:id/renew')
  @HttpCode(200)
  @Throttle(PROVIDER_CALL_THROTTLE)
  @RequirePermissions(PERMISSION.ZATCA_MANAGE)
  renew(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: RenewZatcaDeviceDto,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.devices.renew(this.ctx.requireTenantId(), user.id, id, dto.otp);
  }

  @ApiOperation({ summary: 'Revoke a device, permanently (`zatca.manage`)' })
  @Post('devices/:id/revoke')
  @HttpCode(200)
  @Throttle(PROVIDER_CALL_THROTTLE)
  @RequirePermissions(PERMISSION.ZATCA_MANAGE)
  revoke(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: RevokeZatcaDeviceDto,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.devices.revoke(
      this.ctx.requireTenantId(),
      user.id,
      id,
      dto.reason,
    );
  }

  @ApiOperation({ summary: 'Check a device at the provider (`zatca.manage`)' })
  @Post('devices/:id/refresh')
  @HttpCode(200)
  @Throttle(PROVIDER_CALL_THROTTLE)
  @RequirePermissions(PERMISSION.ZATCA_MANAGE)
  refresh(@Param('id', ParseUUIDPipe) id: string) {
    return this.devices.refresh(this.ctx.requireTenantId(), id);
  }
}
