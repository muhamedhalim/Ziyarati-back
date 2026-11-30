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
import {
  ManualVerificationDto,
  StartEligibilityDto,
} from './dto/eligibility.dto';
import { EligibilityService } from './eligibility.service';
import { NphiesBranchScopeService } from '../nphies-branch-scope.service';

/**
 * Eligibility checks (spec 020, T099 and T101). The check runs in the worker: `POST` answers 202 with the id and the
 * client reads `GET /:id`. Eligibility is never polled at NPHIES (V2.7 §6.4); a re-check is a new request with a new
 * Idempotency-Key. A receptionist holds only `nphies.eligibility.run` (OD-01) and reads the result of the check it ran.
 */
@ApiTags('NPHIES eligibility')
@ApiBearerAuth('JWT-auth')
@Controller('nphies/eligibility-checks')
@UseGuards(PermissionsGuard, ActiveTenantGuard)
@RequireActiveSubscription()
@RequireFeature(FeatureKey.NPHIES)
export class NphiesEligibilityController {
  constructor(
    private readonly eligibility: EligibilityService,
    private readonly branches: NphiesBranchScopeService,
    private readonly ctx: TenantContextService,
  ) {}

  @ApiOperation({
    summary: 'Start an eligibility check',
    description:
      '**Requires `nphies.eligibility.run`.** Idempotent per `Idempotency-Key` (required): the same key returns the same check and never sends a second message.',
  })
  @Post()
  @HttpCode(HttpStatus.ACCEPTED)
  @RequirePermissions(PERMISSION.NPHIES_ELIGIBILITY_RUN)
  async start(
    @Body() dto: StartEligibilityDto,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    const key = requireIdempotencyKey(idempotencyKey);
    const { check } = await this.eligibility.start(
      this.ctx.requireTenantId(),
      user.id,
      dto,
      key,
    );
    return check;
  }

  @ApiOperation({ summary: 'Status and result summary of a check' })
  @Get(':id')
  @RequirePermissions(PERMISSION.NPHIES_ELIGIBILITY_RUN)
  async get(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    await this.branches.assertRecordInScope(
      'nphies_eligibility_checks',
      this.ctx.requireTenantId(),
      id,
      user,
    );
    return this.eligibility.get(this.ctx.requireTenantId(), id);
  }

  @ApiOperation({
    summary: 'Record a verification made outside NPHIES',
    description:
      'A note (who, when, reference) for a check that ended in an error, an unknown outcome, or while NPHIES is disabled. It never makes the check COMPLETE.',
  })
  @Post(':id/manual-verification')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(PERMISSION.NPHIES_ELIGIBILITY_RUN)
  async manual(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: ManualVerificationDto,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    await this.branches.assertRecordInScope(
      'nphies_eligibility_checks',
      this.ctx.requireTenantId(),
      id,
      user,
    );
    return this.eligibility.recordManualVerification(
      this.ctx.requireTenantId(),
      user.id,
      id,
      dto,
    );
  }
}
