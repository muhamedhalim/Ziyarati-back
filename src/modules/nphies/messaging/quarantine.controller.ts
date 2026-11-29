import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiOperation,
  ApiProperty,
  ApiTags,
} from '@nestjs/swagger';
import { IsIn, IsOptional } from 'class-validator';

import { ActiveTenantGuard } from '../../../core/tenant-context/active-tenant.guard';
import { TenantContextService } from '../../../core/tenant-context/tenant-context.service';
import { PERMISSION } from '../../../rbac/rbac.constants';
import { ActivityAuditService } from '../../activity-log/activity-audit.service';
import { CurrentUser } from '../../auth/decorators/current-user.decorator';
import { RequirePermissions } from '../../auth/decorators/permissions.decorator';
import { PermissionsGuard } from '../../auth/guards/permissions.guard';
import type { AuthenticatedUser } from '../../auth/interfaces/authenticated-user.interface';
import { RequireActiveSubscription } from '../../subscription-billing/decorators/require-active-subscription.decorator';
import { RequireFeature } from '../../subscription-billing/decorators/require-feature.decorator';
import { FeatureKey } from '../../subscription-billing/feature-registry';
import { NphiesQuarantineService } from './inbound-matcher.service';

export const NPHIES_QUARANTINE_AUDIT = {
  RESOLVED: 'nphies.quarantine.resolve',
} as const;

class ListQuarantineQuery {
  @IsOptional()
  @IsIn(['OPEN', 'RESOLVED', 'DISCARDED'])
  status?: 'OPEN' | 'RESOLVED' | 'DISCARDED';
}

class ResolveQuarantineDto {
  @ApiProperty({ enum: ['RESOLVED', 'DISCARDED'] })
  @IsIn(['RESOLVED', 'DISCARDED'])
  resolution!: 'RESOLVED' | 'DISCARDED';
}

/**
 * Unmatched inbound items held for review (spec 020, T173; MT-CHK010; data-model E5). `nphies.settings.manage`, audited.
 * The list shows the reason, the age and a coded summary, never a payload. Resolving closes the quarantine row only:
 * it does not apply the message, and another clinic's item is a 404.
 */
@ApiTags('NPHIES quarantine')
@ApiBearerAuth('JWT-auth')
@Controller('nphies/quarantine')
@UseGuards(PermissionsGuard, ActiveTenantGuard)
@RequireActiveSubscription()
@RequireFeature(FeatureKey.NPHIES)
export class NphiesQuarantineController {
  constructor(
    private readonly quarantine: NphiesQuarantineService,
    private readonly audit: ActivityAuditService,
    private readonly ctx: TenantContextService,
  ) {}

  @ApiOperation({ summary: 'List quarantined inbound items (no payload)' })
  @Get()
  @RequirePermissions(PERMISSION.NPHIES_SETTINGS_MANAGE)
  list(@Query() q: ListQuarantineQuery) {
    return this.quarantine.list(this.ctx.requireTenantId(), q.status ?? 'OPEN');
  }

  @ApiOperation({ summary: 'Close one quarantined item (audited)' })
  @Post(':id/resolve')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(PERMISSION.NPHIES_SETTINGS_MANAGE)
  async resolve(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: ResolveQuarantineDto,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    const tenantId = this.ctx.requireTenantId();
    const view = await this.quarantine.resolve(
      tenantId,
      id,
      dto.resolution,
      user.id,
    );
    await this.audit.record({
      tenantId,
      action: NPHIES_QUARANTINE_AUDIT.RESOLVED,
      entityType: 'NphiesQuarantine',
      entityId: id,
      actorUserId: user.id,
      after: { resolution: dto.resolution, reason: view.reason },
    });
    return view;
  }
}
