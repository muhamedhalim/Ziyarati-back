import {
  Body,
  Controller,
  Get,
  HttpCode,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';

import { AppError, ErrorCode } from '../../../common/errors';
import { ROLE } from '../../../rbac/rbac.constants';
import { CurrentUser } from '../../auth/decorators/current-user.decorator';
import { Roles } from '../../auth/decorators/roles.decorator';
import { MfaStepUpGuard } from '../../auth/guards/mfa-step-up.guard';
import { RolesGuard } from '../../auth/guards/roles.guard';
import type { AuthenticatedUser } from '../../auth/interfaces/authenticated-user.interface';
import { SetZatcaStageDto } from './dto/set-zatca-stage.dto';
import { ZatcaPlatformService } from './zatca-platform.service';

/** Platform e-invoicing operations (spec 021). SUPER ADMIN ONLY; these act across clinics. */
@ApiTags('Platform e-invoicing')
@ApiBearerAuth('JWT-auth')
@Controller('platform/zatca')
@UseGuards(RolesGuard)
@Roles(ROLE.SUPER_ADMIN)
export class ZatcaPlatformController {
  constructor(private readonly platform: ZatcaPlatformService) {}

  @ApiOperation({ summary: 'A clinic’s e-invoicing stage and readiness' })
  @Get('tenants/:tenantId')
  overview(@Param('tenantId', ParseUUIDPipe) tenantId: string) {
    return this.platform.overview(tenantId);
  }

  @ApiOperation({
    summary: 'Switch VAT invoicing or the e-invoicing stage of a clinic',
  })
  @Post('tenants/:tenantId/stage')
  @HttpCode(200)
  @UseGuards(MfaStepUpGuard)
  setStage(
    @Param('tenantId', ParseUUIDPipe) tenantId: string,
    @Body() dto: SetZatcaStageDto,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.platform.setStage(tenantId, user.id, dto);
  }

  @ApiOperation({ summary: 'Provider usage for one environment' })
  @Get('usage')
  usage(@Query('environment') environment: string = 'simulation') {
    if (environment !== 'simulation' && environment !== 'production') {
      throw new AppError(ErrorCode.BAD_REQUEST, {
        message: 'environment must be simulation or production',
      });
    }
    return this.platform.usage(environment);
  }
}
