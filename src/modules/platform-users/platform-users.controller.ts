import {
  Body,
  Controller,
  Get,
  Param,
  ParseUUIDPipe,
  Patch,
  Query,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';

import { Roles } from '../auth/decorators/roles.decorator';
import { RolesGuard } from '../auth/guards/roles.guard';
import { MfaStepUpGuard } from '../auth/guards/mfa-step-up.guard';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { ROLE } from '../../rbac/rbac.constants';

import { PlatformUsersService } from './platform-users.service';
import { QueryPlatformUsersDto } from './dto/query-platform-users.dto';
import { UpdateUserEmailDto } from './dto/update-user-email.dto';

/**
 * Super Admin directory of every user on the platform. SUPER ADMIN ONLY, by
 * ROLE (never a permission a clinic role could be granted): a clinic Owner or
 * Manager, Platform Customer Service and Platform Sales all get 403 on every
 * route here, checked on every request by the global JWT guard + RolesGuard.
 * The target is always the `:id` path param (UUID-validated); the actor is
 * always the authenticated principal — nothing in the body names either.
 */
@ApiTags('Platform Users')
@ApiBearerAuth('JWT-auth')
@Controller('platform/users')
@UseGuards(RolesGuard)
@Roles(ROLE.SUPER_ADMIN)
export class PlatformUsersController {
  constructor(private readonly users: PlatformUsersService) {}

  @ApiOperation({ summary: 'List every user on the platform (super admin)' })
  @Get()
  list(@Query() query: QueryPlatformUsersDto) {
    return this.users.list(query);
  }

  @ApiOperation({
    summary: 'Role slugs held by users, for filtering (super admin)',
  })
  @Get('roles')
  listRoles() {
    return this.users.listRoleSlugs();
  }

  @ApiOperation({
    summary: "Correct a user's login email (super admin)",
    description:
      'Updates users.email in place (same id, all relations kept), enforces global uniqueness ' +
      '(409 EMAIL_ALREADY_EXISTS), invalidates pending reset/invitation links, revokes every ' +
      'session and writes an audit row. Requires a fresh 2FA code when MFA step-up is enabled.',
  })
  @Patch(':id/email')
  @UseGuards(MfaStepUpGuard)
  updateEmail(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateUserEmailDto,
    @CurrentUser('id') actorUserId: string,
  ) {
    return this.users.updateEmail(id, dto, actorUserId);
  }
}
