import {
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';

import { requireIdempotencyKey } from '../../../common/http/idempotency-key';
import { ActiveTenantGuard } from '../../../core/tenant-context/active-tenant.guard';
import { TenantContextService } from '../../../core/tenant-context/tenant-context.service';
import { PERMISSION } from '../../../rbac/rbac.constants';
import { CurrentUser } from '../../auth/decorators/current-user.decorator';
import { RequirePermissions } from '../../auth/decorators/permissions.decorator';
import { PermissionsGuard } from '../../auth/guards/permissions.guard';
import type { AuthenticatedUser } from '../../auth/interfaces/authenticated-user.interface';
import { RequireActiveSubscription } from '../../subscription-billing/decorators/require-active-subscription.decorator';
import { RequireFeature } from '../../subscription-billing/decorators/require-feature.decorator';
import { FeatureKey } from '../../subscription-billing/feature-registry';
import { AuthorizationService } from './authorization.service';
import { NphiesBranchScopeService } from '../nphies-branch-scope.service';
import {
  CreateAuthorizationDto,
  ListAuthorizationsQueryDto,
  RestateAuthorizationDto,
} from './dto/authorization.dto';

/**
 * Prior authorization (spec 020, T113; contracts/internal-rest-api.md). Writes need `nphies.authorizations.manage`,
 * reads need `nphies.read`. The send happens in the worker: `submit`, `restate` and `cancel` answer 202 and the client
 * reads `GET /:id`. The tenant always comes from the session; no DTO carries one.
 */
@ApiTags('NPHIES prior authorization')
@ApiBearerAuth('JWT-auth')
@Controller('nphies/authorizations')
@UseGuards(PermissionsGuard, ActiveTenantGuard)
@RequireActiveSubscription()
@RequireFeature(FeatureKey.NPHIES)
export class NphiesAuthorizationController {
  constructor(
    private readonly authorizations: AuthorizationService,
    private readonly branches: NphiesBranchScopeService,
    private readonly ctx: TenantContextService,
  ) {}

  @ApiOperation({
    summary: 'Create a prior authorization draft',
    description:
      '**Requires `nphies.authorizations.manage`.** Idempotent per `Idempotency-Key` (required): the same key returns the same draft. Professional, Dental and Vision only.',
  })
  @Post()
  @HttpCode(HttpStatus.CREATED)
  @RequirePermissions(PERMISSION.NPHIES_AUTHORIZATIONS_MANAGE)
  async create(
    @Body() dto: CreateAuthorizationDto,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    const key = requireIdempotencyKey(idempotencyKey);
    const { authorization } = await this.authorizations.create(
      this.ctx.requireTenantId(),
      user.id,
      dto,
      key,
    );
    return authorization;
  }

  @ApiOperation({
    summary: 'Submit a draft',
    description:
      'Freezes the request and queues it for the worker. A second submit returns the same authorization and never a second message.',
  })
  @Post(':id/submit')
  @HttpCode(HttpStatus.ACCEPTED)
  @RequirePermissions(PERMISSION.NPHIES_AUTHORIZATIONS_MANAGE)
  async submit(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    await this.branches.assertRecordInScope(
      'nphies_authorizations',
      this.ctx.requireTenantId(),
      id,
      user,
    );
    const { authorization } = await this.authorizations.submit(
      this.ctx.requireTenantId(),
      user.id,
      id,
    );
    return authorization;
  }

  @ApiOperation({
    summary: 'Restate an adjudicated authorization',
    description:
      'Creates a NEW version with ALL the services (`related.claim`, relationship `prior`); the original is never edited. 409 while the original has not settled.',
  })
  @Post(':id/restate')
  @HttpCode(HttpStatus.ACCEPTED)
  @RequirePermissions(PERMISSION.NPHIES_AUTHORIZATIONS_MANAGE)
  async restate(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: RestateAuthorizationDto,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    await this.branches.assertRecordInScope(
      'nphies_authorizations',
      this.ctx.requireTenantId(),
      id,
      user,
    );
    const key = requireIdempotencyKey(idempotencyKey);
    const { authorization } = await this.authorizations.restate(
      this.ctx.requireTenantId(),
      user.id,
      id,
      dto,
      key,
    );
    return authorization;
  }

  @ApiOperation({
    summary: 'Cancel an unused authorization',
    description:
      'Sends a cancel Task for the original identifier. The outcome comes only from the parsed Task response. 409 while the authorization has not settled or is already used by a claim.',
  })
  @Post(':id/cancel')
  @HttpCode(HttpStatus.ACCEPTED)
  @RequirePermissions(PERMISSION.NPHIES_AUTHORIZATIONS_MANAGE)
  async cancel(
    @Param('id', ParseUUIDPipe) id: string,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    await this.branches.assertRecordInScope(
      'nphies_authorizations',
      this.ctx.requireTenantId(),
      id,
      user,
    );
    const key = requireIdempotencyKey(idempotencyKey);
    const { authorization } = await this.authorizations.cancel(
      this.ctx.requireTenantId(),
      user.id,
      id,
      key,
    );
    return authorization;
  }

  @ApiOperation({ summary: 'List prior authorizations' })
  @Get()
  @RequirePermissions(PERMISSION.NPHIES_READ)
  async list(
    @Query() query: ListAuthorizationsQueryDto,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    const tenantId = this.ctx.requireTenantId();
    return this.authorizations.list(tenantId, {
      ...query,
      branchIds: await this.branches.listBranchIds(tenantId, user),
    });
  }

  @ApiOperation({ summary: 'One prior authorization, with its adjudication' })
  @Get(':id')
  @RequirePermissions(PERMISSION.NPHIES_READ)
  async get(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    await this.branches.assertRecordInScope(
      'nphies_authorizations',
      this.ctx.requireTenantId(),
      id,
      user,
    );
    return this.authorizations.get(this.ctx.requireTenantId(), id);
  }
}
