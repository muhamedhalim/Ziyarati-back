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
  constructor(private readonly profiles: NphiesProviderProfileService) {}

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
}
