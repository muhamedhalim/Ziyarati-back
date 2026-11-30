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
import { ClaimService } from './claim.service';
import { NphiesBranchScopeService } from '../nphies-branch-scope.service';
import {
  CreateClaimDto,
  FollowUpClaimDto,
  ListClaimsQueryDto,
} from './dto/claim.dto';

/**
 * Claims (spec 020, T121, T126, T128; contracts/internal-rest-api.md). Creating, submitting and following up need
 * `nphies.claims.submit`, cancelling needs `nphies.claims.cancel`, reads need `nphies.read`. The send happens in the
 * worker: `submit`, `follow-up` and `cancel` answer 202 and the client reads `GET /:id`. The tenant always comes from the
 * session. Nullify is not exposed (T127), and no route carries a patient-share, attestation or copay field (T122).
 */
@ApiTags('NPHIES claims')
@ApiBearerAuth('JWT-auth')
@Controller('nphies/claims')
@UseGuards(PermissionsGuard, ActiveTenantGuard)
@RequireActiveSubscription()
@RequireFeature(FeatureKey.NPHIES)
export class NphiesClaimController {
  constructor(
    private readonly claims: ClaimService,
    private readonly branches: NphiesBranchScopeService,
    private readonly ctx: TenantContextService,
  ) {}

  @ApiOperation({
    summary: 'Create a claim draft from an appointment',
    description:
      '**Requires `nphies.claims.submit`.** Idempotent per `Idempotency-Key` (required). Freezes the coded services, prices, diagnoses, care team and coverage of the appointment. Professional, Dental and Vision only. 409 outside the simulator until the patient-share decision (G-LXXXI).',
  })
  @Post()
  @HttpCode(HttpStatus.CREATED)
  @RequirePermissions(PERMISSION.NPHIES_CLAIMS_SUBMIT)
  async create(
    @Body() dto: CreateClaimDto,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    const key = requireIdempotencyKey(idempotencyKey);
    await this.branches.assertAppointmentInScope(
      this.ctx.requireTenantId(),
      dto.appointmentId,
      user,
    );
    const { claim } = await this.claims.create(
      this.ctx.requireTenantId(),
      user.id,
      dto,
      key,
    );
    return claim;
  }

  @ApiOperation({
    summary: 'Submit a claim draft',
    description:
      'Freezes the snapshot and queues the message in one transaction. A second submit returns the same claim and never a second message.',
  })
  @Post(':id/submit')
  @HttpCode(HttpStatus.ACCEPTED)
  @RequirePermissions(PERMISSION.NPHIES_CLAIMS_SUBMIT)
  async submit(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    await this.branches.assertRecordInScope(
      'nphies_claims',
      this.ctx.requireTenantId(),
      id,
      user,
    );
    const { claim } = await this.claims.submit(
      this.ctx.requireTenantId(),
      user.id,
      id,
    );
    return claim;
  }

  @ApiOperation({
    summary: 'Follow-up claim for services added after a complete claim',
    description:
      'Creates and submits a NEW claim with the same episode identifier. 409 unless the original is ADJUDICATED with processing outcome `complete`; the original is never changed.',
  })
  @Post(':id/follow-up')
  @HttpCode(HttpStatus.ACCEPTED)
  @RequirePermissions(PERMISSION.NPHIES_CLAIMS_SUBMIT)
  async followUp(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: FollowUpClaimDto,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    await this.branches.assertRecordInScope(
      'nphies_claims',
      this.ctx.requireTenantId(),
      id,
      user,
    );
    const key = requireIdempotencyKey(idempotencyKey);
    const { claim } = await this.claims.followUp(
      this.ctx.requireTenantId(),
      user.id,
      id,
      dto,
      key,
    );
    return claim;
  }

  @ApiOperation({
    summary: 'Cancel a claim',
    description:
      '**Requires `nphies.claims.cancel`.** Sends a cancel Task for the claim identifier (no nullify). The outcome comes only from the parsed Task response. 409 while the claim has not settled. The cancelled original stays readable.',
  })
  @Post(':id/cancel')
  @HttpCode(HttpStatus.ACCEPTED)
  @RequirePermissions(PERMISSION.NPHIES_CLAIMS_CANCEL)
  async cancel(
    @Param('id', ParseUUIDPipe) id: string,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    await this.branches.assertRecordInScope(
      'nphies_claims',
      this.ctx.requireTenantId(),
      id,
      user,
    );
    const key = requireIdempotencyKey(idempotencyKey);
    const { claim } = await this.claims.cancel(
      this.ctx.requireTenantId(),
      user.id,
      id,
      key,
    );
    return claim;
  }

  @ApiOperation({
    summary: 'Status check of a sent claim',
    description:
      'Sends a status Task for the claim identifier (never polled). The answer is read by its content: a ClaimResponse in it becomes a new adjudication, which is how a claim leaves OUTCOME_UNKNOWN or STALLED. 409 while a status check is in flight, or when nothing was sent.',
  })
  @Post(':id/status-check')
  @HttpCode(HttpStatus.ACCEPTED)
  @RequirePermissions(PERMISSION.NPHIES_CLAIMS_SUBMIT)
  async statusCheck(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    await this.branches.assertRecordInScope(
      'nphies_claims',
      this.ctx.requireTenantId(),
      id,
      user,
    );
    const { claim } = await this.claims.statusCheck(
      this.ctx.requireTenantId(),
      user.id,
      id,
    );
    return claim;
  }

  @ApiOperation({ summary: 'List claims' })
  @Get()
  @RequirePermissions(PERMISSION.NPHIES_READ)
  async list(
    @Query() query: ListClaimsQueryDto,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    const tenantId = this.ctx.requireTenantId();
    return this.claims.list(tenantId, {
      ...query,
      branchIds: await this.branches.listBranchIds(tenantId, user),
    });
  }

  @ApiOperation({ summary: 'One claim, with its adjudication' })
  @Get(':id')
  @RequirePermissions(PERMISSION.NPHIES_READ)
  async get(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    await this.branches.assertRecordInScope(
      'nphies_claims',
      this.ctx.requireTenantId(),
      id,
      user,
    );
    return this.claims.get(this.ctx.requireTenantId(), id);
  }
}
