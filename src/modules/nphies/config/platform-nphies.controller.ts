import {
  Body,
  Controller,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';

import { ROLE } from '../../../rbac/rbac.constants';
import { CurrentUser } from '../../auth/decorators/current-user.decorator';
import { Roles } from '../../auth/decorators/roles.decorator';
import { RolesGuard } from '../../auth/guards/roles.guard';
import type { AuthenticatedUser } from '../../auth/interfaces/authenticated-user.interface';
import { ChangeLicenceDto, VerifyLicenceDto } from './dto/platform-profile.dto';
import { ProductionSwitchDto } from './dto/production-enable.dto';
import { NphiesProductionEnableService } from './production-enable.service';
import { NphiesProviderProfileService } from './provider-profile.service';

/** What a platform reviewer needs back: ids and status, never a credential. */
function summary(p: {
  id: string;
  tenantId: string;
  environment: string;
  status: string;
  licenceVerifiedAt: Date | null;
  productionEnabled: boolean;
}) {
  return {
    id: p.id,
    tenantId: p.tenantId,
    environment: p.environment,
    status: p.status,
    licenceVerifiedAt: p.licenceVerifiedAt,
    productionEnabled: p.productionEnabled,
  };
}

/**
 * Platform NPHIES operations (spec 020, T046, R-36, OD-07).
 *
 * SUPER ADMIN ONLY (`RolesGuard`): `platform_support` and every clinic role are refused (OD-02). These routes
 * act across tenants, so they take the profile id and derive the tenant from the profile. They never contact
 * NPHIES and return no secret.
 */
@ApiTags('Platform NPHIES')
@ApiBearerAuth('JWT-auth')
@Controller('platform/nphies/provider-profiles')
@UseGuards(RolesGuard)
@Roles(ROLE.SUPER_ADMIN)
export class PlatformNphiesController {
  constructor(
    private readonly profiles: NphiesProviderProfileService,
    private readonly production: NphiesProductionEnableService,
  ) {}

  @ApiOperation({
    summary: 'Record the verification of a facility licence',
    description:
      'A reviewer records what the healthcare-facility licence says and the evidence examined. Refused when the licence is expired or not yet valid. No automated registry check is claimed.',
  })
  @Post(':id/verify-licence')
  @HttpCode(HttpStatus.OK)
  async verifyLicence(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: VerifyLicenceDto,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return summary(await this.profiles.verifyLicence(id, dto, user.id));
  }

  @ApiOperation({
    summary: 'Change a locked licence or branch',
    description:
      'Needs a reason code and an evidence reference. Clears the verification, so the new licence must be verified again.',
  })
  @Post(':id/licence-change')
  @HttpCode(HttpStatus.OK)
  async changeLicence(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: ChangeLicenceDto,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return summary(await this.profiles.changeLicence(id, dto, user.id));
  }

  @ApiOperation({
    summary: 'Request production enable for a profile (step 1 of 2)',
    description:
      'Records who asks, why and the evidence references. Refused unless the licence is verified and inside its validity dates and the running version equals the certified version. It never flips the flag: two approvals by distinct platform users do (`/production-enable/approve`).',
  })
  @Post(':id/production-enable')
  @HttpCode(HttpStatus.ACCEPTED)
  requestProductionEnable(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: ProductionSwitchDto,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.production.request(id, dto, user.id);
  }

  @ApiOperation({
    summary: 'Approve a production enable request (step 2 of 2)',
    description:
      'One approval per user. The flag flips on the approval that makes the second DISTINCT approver; the initiator can never be the only approver and a user cannot approve twice.',
  })
  @Post(':id/production-enable/approve')
  @HttpCode(HttpStatus.OK)
  approveProductionEnable(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.production.approve(id, user.id);
  }

  @ApiOperation({
    summary: 'Disable production for a profile (containment b)',
    description:
      'Reason code and evidence reference required. Stops production transmissions for this profile at once; the ledger is kept and held messages resume on re-enable. Also closes an open enable request.',
  })
  @Post(':id/production-disable')
  @HttpCode(HttpStatus.OK)
  disableProduction(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: ProductionSwitchDto,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.production.disable(id, dto, user.id);
  }
}
