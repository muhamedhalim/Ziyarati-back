import {
  Body,
  Controller,
  Get,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';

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
import { CoverageService } from './coverage.service';
import { CreateCoverageDto, UpdateCoverageDto } from './dto/coverage.dto';

/**
 * Insurance coverages of a customer (spec 020, T096). Mounted under `nphies/` so the T090 route conventions apply
 * to it (contracts/internal-rest-api.md lists it as `/customers/:id/coverages`; see phase-3-evidence.md, D-P3-01).
 * The tenant id comes from `TenantContextService`, never from input. The member id is returned masked only.
 */
@ApiTags('NPHIES coverages')
@ApiBearerAuth('JWT-auth')
@Controller('nphies/customers/:customerId/coverages')
@UseGuards(PermissionsGuard, ActiveTenantGuard)
@RequireActiveSubscription()
@RequireFeature(FeatureKey.NPHIES)
export class NphiesCoverageController {
  constructor(
    private readonly coverages: CoverageService,
    private readonly ctx: TenantContextService,
  ) {}

  @ApiOperation({ summary: 'List the coverages of a customer (masked)' })
  @Get()
  @RequirePermissions(PERMISSION.NPHIES_READ)
  list(@Param('customerId', ParseUUIDPipe) customerId: string) {
    return this.coverages.list(this.ctx.requireTenantId(), customerId);
  }

  @ApiOperation({ summary: 'One coverage of a customer (masked)' })
  @Get(':coverageId')
  @RequirePermissions(PERMISSION.NPHIES_READ)
  get(
    @Param('customerId', ParseUUIDPipe) customerId: string,
    @Param('coverageId', ParseUUIDPipe) coverageId: string,
  ) {
    return this.coverages.get(
      this.ctx.requireTenantId(),
      customerId,
      coverageId,
    );
  }

  @ApiOperation({
    summary: 'Add a coverage to a customer',
    description:
      'The coverage starts UNVERIFIED. Only a completed eligibility check can make it ACTIVE.',
  })
  @Post()
  @RequirePermissions(PERMISSION.NPHIES_ELIGIBILITY_RUN)
  create(
    @Param('customerId', ParseUUIDPipe) customerId: string,
    @Body() dto: CreateCoverageDto,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.coverages.create(
      this.ctx.requireTenantId(),
      user.id,
      customerId,
      dto,
    );
  }

  @ApiOperation({
    summary: 'Edit a coverage',
    description:
      'Changing the payer or the member id resets the coverage to UNVERIFIED.',
  })
  @Patch(':coverageId')
  @RequirePermissions(PERMISSION.NPHIES_ELIGIBILITY_RUN)
  update(
    @Param('customerId', ParseUUIDPipe) customerId: string,
    @Param('coverageId', ParseUUIDPipe) coverageId: string,
    @Body() dto: UpdateCoverageDto,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.coverages.update(
      this.ctx.requireTenantId(),
      user.id,
      customerId,
      coverageId,
      dto,
    );
  }
}
