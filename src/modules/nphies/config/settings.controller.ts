import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Put,
  Query,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';

import { ActiveTenantGuard } from '../../../core/tenant-context/active-tenant.guard';
import { TenantContextService } from '../../../core/tenant-context/tenant-context.service';
import { NphiesProviderProfile } from '../../../entities/Nphies/NphiesProviderProfile';
import { PERMISSION } from '../../../rbac/rbac.constants';
import { ActivityAuditService } from '../../activity-log/activity-audit.service';
import { CurrentUser } from '../../auth/decorators/current-user.decorator';
import { RequirePermissions } from '../../auth/decorators/permissions.decorator';
import { PermissionsGuard } from '../../auth/guards/permissions.guard';
import type { AuthenticatedUser } from '../../auth/interfaces/authenticated-user.interface';
import { RequireActiveSubscription } from '../../subscription-billing/decorators/require-active-subscription.decorator';
import { RequireFeature } from '../../subscription-billing/decorators/require-feature.decorator';
import { FeatureKey } from '../../subscription-billing/feature-registry';
import { NphiesCodeMappingService } from './code-mapping.service';
import {
  CreateProviderProfileDto,
  LinkTenantPayerDto,
  ListByProfileQuery,
  ListCodeMappingsQuery,
  MapCodeDto,
  PayerValidationDto,
  RequiredProfileQuery,
  SetBranchEnabledDto,
  UpdateProviderProfileDto,
} from './dto/settings.dto';
import { NphiesPayerRegistryService } from './payer-registry.service';
import { NphiesProviderProfileService } from './provider-profile.service';
import { NphiesTenantPayerService } from './tenant-payer.service';

/** Audit actions of the clinic settings writes (additive; platform-only, not in the clinic activity allow-list). */
export const NPHIES_SETTINGS_AUDIT = {
  TENANT_PAYER_LINKED: 'nphies.tenant_payer.link',
  TENANT_PAYER_REMOVED: 'nphies.tenant_payer.remove',
  CODE_MAPPED: 'nphies.code_mapping.map',
  CODE_MAPPING_REMOVED: 'nphies.code_mapping.remove',
  CODE_MAPPING_PAYER_VALIDATED: 'nphies.code_mapping.payer_validated',
} as const;

/** What a clinic sees of its own profile: never a credential, and the production switch is read-only. */
function profileView(p: NphiesProviderProfile) {
  return {
    id: p.id,
    environment: p.environment,
    branchId: p.branchId,
    displayName: p.displayName,
    providerType: p.providerType,
    status: p.status,
    licenceSystem: p.licenceSystem,
    licenceValue: p.licenceValue,
    licenceVerified: p.licenceVerifiedAt !== null,
    claimIdentifierSystem: p.claimIdentifierSystem,
    episodeIdentifierSystem: p.episodeIdentifierSystem,
    invoiceIdentifierSystem: p.invoiceIdentifierSystem,
    branchEnabled: p.branchEnabled,
    productionEnabled: p.productionEnabled,
  };
}

/**
 * The clinic's NPHIES settings (spec 020, T179; contracts/internal-rest-api.md): provider profiles, the payers the clinic
 * contracts with and the service to NPHIES code mappings. The tenant always comes from `TenantContextService`; a foreign
 * id is a 404. `production_enabled` is shown but is not writable here (Principle C): only the platform flips it. Every
 * write is audited with ids and field names, never a value that could be a secret.
 */
@ApiTags('NPHIES provider profiles')
@ApiBearerAuth('JWT-auth')
@UseGuards(PermissionsGuard, ActiveTenantGuard)
@RequireActiveSubscription()
@RequireFeature(FeatureKey.NPHIES)
@Controller('nphies/provider-profiles')
export class NphiesProviderProfileController {
  constructor(
    private readonly profiles: NphiesProviderProfileService,
    private readonly ctx: TenantContextService,
  ) {}

  @ApiOperation({ summary: "List this clinic's NPHIES provider profiles" })
  @Get()
  @RequirePermissions(PERMISSION.NPHIES_SETTINGS_MANAGE)
  async listProfiles() {
    return (await this.profiles.listForTenant(this.ctx.requireTenantId())).map(
      profileView,
    );
  }

  @ApiOperation({
    summary: 'Create a provider profile (DRAFT, every switch off)',
  })
  @Post()
  @RequirePermissions(PERMISSION.NPHIES_SETTINGS_MANAGE)
  async createProfile(
    @Body() dto: CreateProviderProfileDto,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return profileView(
      await this.profiles.createForTenant(
        this.ctx.requireTenantId(),
        dto,
        user.id,
      ),
    );
  }

  @ApiOperation({
    summary: 'Edit a provider profile',
    description:
      'Once the profile is REGISTERED or later the licence fields return 409 NPHIES_PROFILE_LICENCE_LOCKED. `production_enabled`, the status and the licence verification are not writable here.',
  })
  @Patch(':id')
  @RequirePermissions(PERMISSION.NPHIES_SETTINGS_MANAGE)
  async updateProfile(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateProviderProfileDto,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return profileView(
      await this.profiles.updateForTenant(
        this.ctx.requireTenantId(),
        id,
        dto,
        user.id,
      ),
    );
  }

  @ApiOperation({
    summary: "The clinic's own NPHIES switch for one profile",
    description:
      'Not `production_enabled`, and turning it on never makes anything sendable by itself: the transmit guard re-reads every switch at send time.',
  })
  @Put(':id/branch-enabled')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(PERMISSION.NPHIES_SETTINGS_MANAGE)
  async setBranchEnabled(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: SetBranchEnabledDto,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return profileView(
      await this.profiles.setBranchEnabled(
        this.ctx.requireTenantId(),
        id,
        dto.enabled,
        user.id,
      ),
    );
  }
}

@ApiTags('NPHIES payers')
@ApiBearerAuth('JWT-auth')
@UseGuards(PermissionsGuard, ActiveTenantGuard)
@RequireActiveSubscription()
@RequireFeature(FeatureKey.NPHIES)
@Controller('nphies/payers')
export class NphiesPayerController {
  constructor(
    private readonly profiles: NphiesProviderProfileService,
    private readonly registry: NphiesPayerRegistryService,
    private readonly ctx: TenantContextService,
  ) {}

  @ApiOperation({
    summary: 'The platform payer registry for the environment of a profile',
  })
  @Get()
  @RequirePermissions(PERMISSION.NPHIES_READ)
  async listPayers(@Query() q: RequiredProfileQuery) {
    const profile = await this.profiles.getForTenant(
      this.ctx.requireTenantId(),
      q.providerProfileId,
    );
    const rows = await this.registry.list(
      profile.environment as 'simulated' | 'oba' | 'production',
      { activeOnly: true },
    );
    return rows.map((p) => ({
      id: p.id,
      nameEn: p.nameEn,
      nameAr: p.nameAr,
      kind: p.kind,
      licenceValue: p.licenceValue,
    }));
  }
}

@ApiTags('NPHIES contracted payers')
@ApiBearerAuth('JWT-auth')
@UseGuards(PermissionsGuard, ActiveTenantGuard)
@RequireActiveSubscription()
@RequireFeature(FeatureKey.NPHIES)
@Controller('nphies/tenant-payers')
export class NphiesTenantPayerController {
  constructor(
    private readonly tenantPayers: NphiesTenantPayerService,
    private readonly audit: ActivityAuditService,
    private readonly ctx: TenantContextService,
  ) {}

  @ApiOperation({ summary: "This clinic's contracted payers" })
  @Get()
  @RequirePermissions(PERMISSION.NPHIES_READ)
  async listTenantPayers(@Query() q: ListByProfileQuery) {
    return this.tenantPayers.list(
      this.ctx.requireTenantId(),
      q.providerProfileId,
    );
  }

  @ApiOperation({
    summary: 'Link a registry payer to a profile (idempotent)',
    description:
      'Linking again reactivates and updates the same link. Only a payer of the registry, in the same environment, can be linked.',
  })
  @Put()
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(PERMISSION.NPHIES_SETTINGS_MANAGE)
  async linkTenantPayer(
    @Body() dto: LinkTenantPayerDto,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    const tenantId = this.ctx.requireTenantId();
    const row = await this.tenantPayers.link(
      tenantId,
      dto.providerProfileId,
      dto.payerId,
      { contractReference: dto.contractReference, isActive: dto.isActive },
    );
    await this.audit.record({
      tenantId,
      action: NPHIES_SETTINGS_AUDIT.TENANT_PAYER_LINKED,
      entityType: 'NphiesTenantPayer',
      entityId: row.id,
      actorUserId: user.id,
      after: { payerId: row.payerId, isActive: row.isActive },
    });
    return row;
  }

  @ApiOperation({ summary: 'Remove a payer link' })
  @Delete(':id')
  @HttpCode(HttpStatus.NO_CONTENT)
  @RequirePermissions(PERMISSION.NPHIES_SETTINGS_MANAGE)
  async removeTenantPayer(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    const tenantId = this.ctx.requireTenantId();
    await this.tenantPayers.remove(tenantId, id);
    await this.audit.record({
      tenantId,
      action: NPHIES_SETTINGS_AUDIT.TENANT_PAYER_REMOVED,
      entityType: 'NphiesTenantPayer',
      entityId: id,
      actorUserId: user.id,
    });
  }
}

@ApiTags('NPHIES code mappings')
@ApiBearerAuth('JWT-auth')
@UseGuards(PermissionsGuard, ActiveTenantGuard)
@RequireActiveSubscription()
@RequireFeature(FeatureKey.NPHIES)
@Controller('nphies/code-mappings')
export class NphiesCodeMappingController {
  constructor(
    private readonly mappings: NphiesCodeMappingService,
    private readonly audit: ActivityAuditService,
    private readonly ctx: TenantContextService,
  ) {}

  @ApiOperation({ summary: "This clinic's service to NPHIES code mappings" })
  @Get()
  @RequirePermissions(PERMISSION.NPHIES_SETTINGS_MANAGE)
  async listMappings(@Query() q: ListCodeMappingsQuery) {
    return this.mappings.list(this.ctx.requireTenantId(), q.serviceId);
  }

  @ApiOperation({
    summary: 'Map a service to a code of an imported list (idempotent)',
    description:
      'Free-text codes are refused: the code must be in the ACTIVE imported version of the named list.',
  })
  @Put()
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(PERMISSION.NPHIES_SETTINGS_MANAGE)
  async mapCode(
    @Body() dto: MapCodeDto,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    const tenantId = this.ctx.requireTenantId();
    const row = await this.mappings.map(tenantId, dto);
    await this.audit.record({
      tenantId,
      action: NPHIES_SETTINGS_AUDIT.CODE_MAPPED,
      entityType: 'NphiesCodeMapping',
      entityId: row.id,
      actorUserId: user.id,
      after: { serviceId: row.serviceId, claimType: row.claimType },
    });
    return row;
  }

  @ApiOperation({
    summary: 'Record that a mapping was validated with a linked payer',
  })
  @Post(':id/payer-validation')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(PERMISSION.NPHIES_SETTINGS_MANAGE)
  async validateWithPayer(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: PayerValidationDto,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    const tenantId = this.ctx.requireTenantId();
    const row = await this.mappings.recordPayerValidation(
      tenantId,
      id,
      dto.payerId,
    );
    await this.audit.record({
      tenantId,
      action: NPHIES_SETTINGS_AUDIT.CODE_MAPPING_PAYER_VALIDATED,
      entityType: 'NphiesCodeMapping',
      entityId: id,
      actorUserId: user.id,
      after: { payerId: dto.payerId },
    });
    return row;
  }

  @ApiOperation({ summary: 'Remove a code mapping' })
  @Delete(':id')
  @HttpCode(HttpStatus.NO_CONTENT)
  @RequirePermissions(PERMISSION.NPHIES_SETTINGS_MANAGE)
  async removeMapping(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    const tenantId = this.ctx.requireTenantId();
    await this.mappings.remove(tenantId, id);
    await this.audit.record({
      tenantId,
      action: NPHIES_SETTINGS_AUDIT.CODE_MAPPING_REMOVED,
      entityType: 'NphiesCodeMapping',
      entityId: id,
      actorUserId: user.id,
    });
  }
}
