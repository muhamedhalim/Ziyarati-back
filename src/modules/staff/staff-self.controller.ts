import { Body, Controller, Get, Put, Query, UseGuards } from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiForbiddenResponse,
  ApiNotFoundResponse,
  ApiOkResponse,
  ApiOperation,
  ApiTags,
  ApiUnauthorizedResponse,
  ApiUnprocessableEntityResponse,
} from '@nestjs/swagger';

import { StaffService } from './staff.service';
import { StaffScheduleService } from './staff-schedule.service';
import { StaffTimeOffService } from './staff-time-off.service';
import { StaffScopeService } from '../../core/staff-scope/staff-scope.service';
import { CompensationLedgerService } from './compensation/compensation-ledger.service';
import { QueryStatementDto } from './compensation/dto/compensation.dto';
import { AppError, ErrorCode } from '../../common/errors';

import { RequireActiveSubscription } from '../entitlements/decorators/require-active-subscription.decorator';

import { CurrentUser } from '../auth/decorators/current-user.decorator';
import type { AuthenticatedUser } from '../auth/interfaces/authenticated-user.interface';
import { RequirePermissions } from '../auth/decorators/permissions.decorator';
import { PermissionsGuard } from '../auth/guards/permissions.guard';
import { UpsertOwnMedicalProfileDto } from './dto/medical-profile.dto';
import { PERMISSION } from '../../rbac/rbac.constants';
import { TenantContextService } from '../../core/tenant-context/tenant-context.service';
import { ActiveTenantGuard } from '../../core/tenant-context/active-tenant.guard';
import { RequireFeature } from '../entitlements/decorators/require-feature.decorator';
import { FeatureKey } from '../entitlements/feature-registry';
import { S_ERROR, S_STAFF, S_SCHEDULE, S_TIME_OFF } from './staff-api.schemas';

/**
 * The caller's own staff profile, schedules, time off and pay (`/staff/me…`).
 * No id is accepted on these routes.
 *
 * Registration order matters and lives in `StaffModule.controllers`: the
 * `me` routes (StaffSelfController) and the static paths on StaffController
 * are mounted before any `:id` route, because Express matches in order.
 * `staff-controllers-order.spec.ts` pins it.
 */
@ApiTags('Staff')
@ApiBearerAuth('JWT-auth')
@RequireFeature(FeatureKey.STAFF)
@Controller('staff')
@UseGuards(PermissionsGuard, ActiveTenantGuard)
@RequireActiveSubscription()
export class StaffSelfController {
  constructor(
    private readonly staff: StaffService,
    private readonly schedules: StaffScheduleService,
    private readonly timeOff: StaffTimeOffService,
    private readonly ctx: TenantContextService,
    /** The one authority on "which StaffProfile, if any, IS this caller". */
    private readonly staffScope: StaffScopeService,
    /** Spec 018 (T100): the caller's own compensation statement and payouts. */
    private readonly compensation: CompensationLedgerService,
  ) {}

  // ────────────────────────── Own profile ("me") ──────────────────────────── //
  //
  // Three routes for a caller who holds only `staff.read_own` (today: the
  // `doctor` role — see rbac.constants.ts) and no `staff.read` at all. `me`
  // is a literal path segment, not a param: the caller's own StaffProfile id
  // comes from `StaffScopeService.resolveOwnStaffId`, and NO id is ever
  // accepted from the client on these three routes. There is therefore no
  // IDOR surface to defend here — the request shape itself makes "ask for
  // someone else's profile" inexpressible, which is why these are declared
  // as `me`, not as a widened `GET /staff/:id`. This controller is registered
  // BEFORE StaffController (see StaffModule): NestJS matches route patterns in
  // registration order, and `me` would otherwise be swallowed by the `:id` param.

  @ApiOperation({
    summary: "Get the caller's own staff profile",
    description: `
**Protected — requires \`staff.read_own\`. Clinic must be active.**

Returns the CALLER's own staff profile — never another staff member's; no id
is accepted in the request. 404 if the caller has no StaffProfile in this
tenant.

**Who can call this:** Doctor (\`staff.read_own\`), or any other role future
work delegates this permission to.
    `.trim(),
  })
  @ApiOkResponse({
    description: "The caller's own staff profile.",
    schema: S_STAFF,
  })
  @ApiUnauthorizedResponse({
    description: 'Missing or invalid access token.',
    schema: S_ERROR,
  })
  @ApiForbiddenResponse({
    description: 'Caller lacks `staff.read_own`, or clinic inactive.',
    schema: S_ERROR,
  })
  @ApiNotFoundResponse({
    description: 'The caller has no StaffProfile in this tenant.',
    schema: S_ERROR,
  })
  @Get('me')
  @RequirePermissions(PERMISSION.STAFF_READ_OWN)
  async findOwn(@CurrentUser() user: AuthenticatedUser) {
    const tenantId = this.ctx.requireTenantId();
    const ownId = await this.staffScope.resolveOwnStaffId(tenantId, user.id);
    if (!ownId) {
      throw new AppError(ErrorCode.NOT_FOUND, {
        message: 'Staff member not found',
      });
    }
    return this.staff.findOne(tenantId, ownId);
  }

  @ApiOperation({
    summary: "The owner's own medical provider profile",
    description: `**Protected — requires \`staff.update\` AND the \`owner\` role.** \`staffId\` is null until the profile has been enabled once.`,
  })
  @Get('me/medical-profile')
  @RequirePermissions(PERMISSION.STAFF_UPDATE)
  ownMedicalProfile(@CurrentUser('id') userId: string) {
    return this.staff.getOwnMedicalProfile(this.ctx.requireTenantId(), userId);
  }

  @ApiOperation({
    summary: 'Enable, edit or disable the owner medical provider profile',
    description: `**Protected — requires \`staff.update\` AND the \`owner\` role.** Extends the owner's existing account with a professional grade and classifications; no user or seat is created. Disabling hides the owner from every provider list and keeps the data.`,
  })
  @ApiUnprocessableEntityResponse({
    description:
      'MEDICAL_PROFILE_REQUIRED or CATEGORY_NOT_SELECTED (`publicContext.reason`).',
    schema: S_ERROR,
  })
  @Put('me/medical-profile')
  @RequirePermissions(PERMISSION.STAFF_UPDATE)
  upsertOwnMedicalProfile(
    @CurrentUser('id') userId: string,
    @Body() dto: UpsertOwnMedicalProfileDto,
  ) {
    return this.staff.upsertOwnMedicalProfile(
      this.ctx.requireTenantId(),
      userId,
      dto,
    );
  }

  @ApiOperation({
    summary: "The caller's own compensation statement",
    description: `**Protected — requires \`compensation.read_own\`. Clinic must be active.** Returns the CALLER's own statement only: no staff id is accepted, so another doctor's statement cannot be requested. 404 if the caller has no StaffProfile in this tenant.`,
  })
  @Get('me/compensation/statement')
  @RequirePermissions(PERMISSION.COMPENSATION_READ_OWN)
  async ownCompensationStatement(
    @CurrentUser() user: AuthenticatedUser,
    @Query() query: QueryStatementDto,
  ) {
    const tenantId = this.ctx.requireTenantId();
    const ownId = await this.staffScope.resolveOwnStaffId(tenantId, user.id);
    if (!ownId) {
      throw new AppError(ErrorCode.NOT_FOUND, {
        message: 'Staff member not found',
      });
    }
    return this.compensation.statement(tenantId, ownId, query);
  }

  @ApiOperation({
    summary: "The caller's own payout history",
    description: `**Protected — requires \`compensation.read_own\`. Clinic must be active.** The CALLER's own payout requests and executed payouts; 404 if they have no StaffProfile.`,
  })
  @Get('me/compensation/payouts')
  @RequirePermissions(PERMISSION.COMPENSATION_READ_OWN)
  async ownCompensationPayouts(@CurrentUser() user: AuthenticatedUser) {
    const tenantId = this.ctx.requireTenantId();
    const ownId = await this.staffScope.resolveOwnStaffId(tenantId, user.id);
    if (!ownId) {
      throw new AppError(ErrorCode.NOT_FOUND, {
        message: 'Staff member not found',
      });
    }
    return this.compensation.payoutHistory(tenantId, ownId);
  }

  @ApiOperation({
    summary: "List the caller's own weekly schedule",
    description: `**Protected — requires \`staff.read_own\`. Clinic must be active.** Returns the CALLER's own schedule slots only; 404 if they have no StaffProfile.`,
  })
  @ApiOkResponse({
    description: "The caller's own schedule slots.",
    schema: { type: 'array', items: S_SCHEDULE },
  })
  @ApiUnauthorizedResponse({
    description: 'Missing or invalid access token.',
    schema: S_ERROR,
  })
  @ApiForbiddenResponse({
    description: 'Caller lacks `staff.read_own`, or clinic inactive.',
    schema: S_ERROR,
  })
  @ApiNotFoundResponse({
    description: 'The caller has no StaffProfile in this tenant.',
    schema: S_ERROR,
  })
  @Get('me/schedules')
  @RequirePermissions(PERMISSION.STAFF_READ_OWN)
  async findOwnSchedules(@CurrentUser() user: AuthenticatedUser) {
    const tenantId = this.ctx.requireTenantId();
    const ownId = await this.staffScope.resolveOwnStaffId(tenantId, user.id);
    if (!ownId) {
      throw new AppError(ErrorCode.NOT_FOUND, {
        message: 'Staff member not found',
      });
    }
    return this.schedules.listSchedules(tenantId, ownId);
  }

  @ApiOperation({
    summary: "List the caller's own time off",
    description: `**Protected — requires \`staff.read_own\`. Clinic must be active.** Returns the CALLER's own time-off records only; 404 if they have no StaffProfile.`,
  })
  @ApiOkResponse({
    description: "The caller's own time-off records.",
    schema: { type: 'array', items: S_TIME_OFF },
  })
  @ApiUnauthorizedResponse({
    description: 'Missing or invalid access token.',
    schema: S_ERROR,
  })
  @ApiForbiddenResponse({
    description: 'Caller lacks `staff.read_own`, or clinic inactive.',
    schema: S_ERROR,
  })
  @ApiNotFoundResponse({
    description: 'The caller has no StaffProfile in this tenant.',
    schema: S_ERROR,
  })
  @Get('me/time-off')
  @RequirePermissions(PERMISSION.STAFF_READ_OWN)
  async findOwnTimeOff(@CurrentUser() user: AuthenticatedUser) {
    const tenantId = this.ctx.requireTenantId();
    const ownId = await this.staffScope.resolveOwnStaffId(tenantId, user.id);
    if (!ownId) {
      throw new AppError(ErrorCode.NOT_FOUND, {
        message: 'Staff member not found',
      });
    }
    return this.timeOff.list(tenantId, ownId);
  }
}
