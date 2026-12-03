import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  ParseUUIDPipe,
  Put,
  Query,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';

import { TenantContextService } from '../../core/tenant-context/tenant-context.service';
import { PERMISSION, ROLE } from '../../rbac/rbac.constants';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { RequirePermissions } from '../auth/decorators/permissions.decorator';
import { Roles } from '../auth/decorators/roles.decorator';
import { PermissionsGuard } from '../auth/guards/permissions.guard';
import { RolesGuard } from '../auth/guards/roles.guard';
import type { AuthenticatedUser } from '../auth/interfaces/authenticated-user.interface';
import { FeatureKey } from '../subscription-billing/feature-registry';
import { NoEntitlementRequired } from '../subscription-billing/decorators/no-entitlement-required.decorator';
import { RequireActiveSubscription } from '../subscription-billing/decorators/require-active-subscription.decorator';
import {
  StaffTargetsQueryDto,
  UpsertStaffTargetDto,
} from './dto/staff-targets.dto';
import { StaffTargetsService } from './staff-targets.service';

/**
 * Per-staff appointment / revenue goals.
 *
 * Authorization is enforced HERE by guards (never by hiding UI):
 *  - list / set / delete: clinic `owner` only.
 *  - `me`: a staff member reading ONLY their own goals + results
 *    (`staff.read_own`); the staff profile is derived from the token, so there
 *    is no id to tamper with.
 * `me` is declared before `:id` so it matches literally.
 */
@ApiTags('Staff Targets')
// Operational data (staff revenue/appointment results): closed once the clinic
// has no platform access, even though it belongs to the always-on shell (SUB-06).
@RequireActiveSubscription()
@NoEntitlementRequired(FeatureKey.CORE_WORKSPACE)
@Controller('staff-targets')
@ApiBearerAuth('JWT-auth')
export class StaffTargetsController {
  constructor(
    private readonly service: StaffTargetsService,
    private readonly ctx: TenantContextService,
  ) {}

  @ApiOperation({
    summary:
      'Doctor / branch manager goals and progress for a day / week / month (owner)',
    description:
      '**Protected — `owner` role.** Every active doctor and branch manager of the clinic with their goals and results for the period containing `date` (default today, clinic timezone). Other staff appear only if they already hold a goal for that period (`eligible: false`, read-only). Results are computed server-side from completed appointments and net collected revenue.',
  })
  @Get()
  @UseGuards(RolesGuard)
  @Roles(ROLE.OWNER)
  list(@Query() q: StaffTargetsQueryDto) {
    return this.service.list(this.ctx.requireTenantId(), q);
  }

  @ApiOperation({
    summary: 'My own goals and progress (staff self-service)',
    description:
      '**Protected — `staff.read_own`.** Only the caller’s own staff profile; never accepts a staff id.',
  })
  @Get('me')
  @UseGuards(PermissionsGuard)
  @RequirePermissions(PERMISSION.STAFF_READ_OWN)
  mine(
    @Query() q: StaffTargetsQueryDto,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.service.listOwn(this.ctx.requireTenantId(), user.id, q);
  }

  @ApiOperation({
    summary: 'Create or change a staff member’s goals for a period (owner)',
    description:
      '**Protected — `owner` role.** Upsert keyed on (staff, period type, period start). Only doctors and branch managers (422 `STAFF_NOT_TARGET_ELIGIBLE` otherwise). Past periods are rejected; omitted goals keep their value, `null` clears one.',
  })
  @Put()
  @UseGuards(RolesGuard)
  @Roles(ROLE.OWNER)
  upsert(
    @Body() dto: UpsertStaffTargetDto,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.service.upsert(this.ctx.requireTenantId(), user.id, dto);
  }

  @ApiOperation({
    summary: 'Delete a staff goal (owner)',
    description:
      '**Protected — `owner` role.** Tenant-scoped; foreign id → 404.',
  })
  @Delete(':id')
  @UseGuards(RolesGuard)
  @Roles(ROLE.OWNER)
  remove(@Param('id', ParseUUIDPipe) id: string) {
    return this.service.remove(this.ctx.requireTenantId(), id);
  }
}
