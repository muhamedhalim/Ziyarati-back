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
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { IsUUID } from 'class-validator';

import { ActiveTenantGuard } from '../../../core/tenant-context/active-tenant.guard';
import { TenantContextService } from '../../../core/tenant-context/tenant-context.service';
import { PERMISSION, ROLE } from '../../../rbac/rbac.constants';
import { CurrentUser } from '../../auth/decorators/current-user.decorator';
import { RequirePermissions } from '../../auth/decorators/permissions.decorator';
import { Roles } from '../../auth/decorators/roles.decorator';
import { PermissionsGuard } from '../../auth/guards/permissions.guard';
import { RolesGuard } from '../../auth/guards/roles.guard';
import type { AuthenticatedUser } from '../../auth/interfaces/authenticated-user.interface';
import { RequireActiveSubscription } from '../../subscription-billing/decorators/require-active-subscription.decorator';
import { RequireFeature } from '../../subscription-billing/decorators/require-feature.decorator';
import { FeatureKey } from '../../subscription-billing/feature-registry';
import { RevokeCredentialDto, UploadCredentialDto } from './dto/credential.dto';
import { NphiesCredentialService } from './credential.service';

class ListCredentialsQuery {
  @IsUUID()
  providerProfileId!: string;
}

/**
 * Client-certificate credentials of the clinic's own provider profiles (spec 020, T065, T067, T068).
 * The tenant id comes from `TenantContextService`, never from input. Every response is metadata only:
 * no key, no chain, no passphrase.
 */
@ApiTags('NPHIES credentials')
@ApiBearerAuth('JWT-auth')
@Controller('nphies/credentials')
@UseGuards(PermissionsGuard, ActiveTenantGuard)
@RequireActiveSubscription()
@RequireFeature(FeatureKey.NPHIES)
export class NphiesCredentialController {
  constructor(
    private readonly credentials: NphiesCredentialService,
    private readonly ctx: TenantContextService,
  ) {}

  @ApiOperation({
    summary:
      'List the certificate credentials of a provider profile (metadata only)',
  })
  @Get()
  @RequirePermissions(PERMISSION.NPHIES_SETTINGS_MANAGE)
  list(@Query() q: ListCredentialsQuery) {
    return this.credentials.list(
      this.ctx.requireTenantId(),
      q.providerProfileId,
    );
  }

  @ApiOperation({
    summary:
      'Upload a client certificate and its private key (PEM pair or PKCS#12)',
    description:
      'The key is encrypted before it is stored and is never returned. The credential starts PENDING; activate it to use it.',
  })
  @Post()
  @RequirePermissions(PERMISSION.NPHIES_SETTINGS_MANAGE)
  upload(
    @Body() dto: UploadCredentialDto,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.credentials.upload(
      this.ctx.requireTenantId(),
      user.id,
      dto.providerProfileId,
      {
        certificatePem: dto.certificatePem,
        privateKeyPem: dto.privateKeyPem,
        pkcs12: dto.pkcs12Base64
          ? Buffer.from(dto.pkcs12Base64, 'base64')
          : undefined,
        passphrase: dto.passphrase,
      },
    );
  }

  @ApiOperation({
    summary:
      'Activate a pending credential; the previous active one is retired',
  })
  @Post(':id/activate')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(PERMISSION.NPHIES_SETTINGS_MANAGE)
  activate(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.credentials.activate(this.ctx.requireTenantId(), user.id, id);
  }

  @ApiOperation({
    summary: 'Revoke a credential at once; its key material is erased',
  })
  @Post(':id/revoke')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(PERMISSION.NPHIES_SETTINGS_MANAGE)
  revoke(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: RevokeCredentialDto,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.credentials.revoke(
      this.ctx.requireTenantId(),
      user.id,
      id,
      dto.reason,
    );
  }
}

/** Platform equivalent of revoke (T068): super admin only, so a compromised key can be cut off at once. */
@ApiTags('Platform NPHIES')
@ApiBearerAuth('JWT-auth')
@Controller('platform/nphies/credentials')
@UseGuards(RolesGuard)
@Roles(ROLE.SUPER_ADMIN)
export class PlatformNphiesCredentialController {
  constructor(private readonly credentials: NphiesCredentialService) {}

  @ApiOperation({
    summary: 'Revoke any clinic credential at once (super admin)',
  })
  @Post(':id/revoke')
  @HttpCode(HttpStatus.OK)
  revoke(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: RevokeCredentialDto,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.credentials.revokeByPlatform(user.id, id, dto.reason);
  }
}
