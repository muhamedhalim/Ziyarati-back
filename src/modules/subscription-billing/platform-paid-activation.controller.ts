import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Post,
  UseGuards,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiOkResponse,
  ApiOperation,
  ApiTags,
} from '@nestjs/swagger';

import { Roles } from '../auth/decorators/roles.decorator';
import { MfaStepUpGuard } from '../auth/guards/mfa-step-up.guard';
import { RolesGuard } from '../auth/guards/roles.guard';
import { ROLE } from '../../rbac/rbac.constants';
import { TenantContextService } from '../../core/tenant-context/tenant-context.service';
import { ActivatePaidDto } from './dto/paid-activation.dto';
import { PaidActivationService } from './paid-activation.service';

/**
 * PLATFORM-ONLY: the one-time FREE → PAID switch (subscription audit 2026-11-11,
 * SUB-01). Read the report, then run the activation once; see
 * {@link PaidActivationService} for why a bare `PUT /platform/billing/mode`
 * is refused until this has run.
 */
@ApiTags('Platform Billing (Super Admin)')
@ApiBearerAuth('JWT-auth')
@Controller('platform/billing/paid-activation')
@UseGuards(RolesGuard)
@Roles(ROLE.SUPER_ADMIN)
export class PlatformPaidActivationController {
  constructor(
    private readonly activation: PaidActivationService,
    private readonly ctx: TenantContextService,
  ) {}

  @ApiOperation({
    summary: 'Readiness report for the FREE → PAID switch (read-only)',
    description:
      'Counts the clinics that would be locked the moment enforcement starts, whether an active plan exists to buy, the trial length and messaging switch, and whether the activation already ran. `uncovered` must be 0 after the activation.',
  })
  @ApiOkResponse({ description: 'The readiness report.' })
  @Get()
  readiness() {
    return this.activation.readiness();
  }

  @ApiOperation({
    summary: 'Switch the platform to PAID, once, safely',
    description:
      'In one transaction: gives every approved clinic that would otherwise be locked a fresh trial window, turns trial messaging on, sets paid mode and stamps the activation — or does none of it. 409 when already activated or when `expectedClinics` is stale; 422 when no active plan exists or a clinic would still be locked.',
  })
  @Post()
  @UseGuards(MfaStepUpGuard)
  @HttpCode(HttpStatus.OK)
  activate(@Body() dto: ActivatePaidDto) {
    return this.activation.activate(
      { reason: dto.reason, expectedClinics: dto.expectedClinics },
      this.ctx.getUser()?.id,
    );
  }
}
