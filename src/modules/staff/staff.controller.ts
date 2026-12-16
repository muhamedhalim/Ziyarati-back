import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import {
  ApiBadRequestResponse,
  ApiBearerAuth,
  ApiConflictResponse,
  ApiCreatedResponse,
  ApiForbiddenResponse,
  ApiNoContentResponse,
  ApiNotFoundResponse,
  ApiOkResponse,
  ApiOperation,
  ApiParam,
  ApiTags,
  ApiUnauthorizedResponse,
  ApiUnprocessableEntityResponse,
} from '@nestjs/swagger';

import { StaffService } from './staff.service';
import { StaffScheduleService } from './staff-schedule.service';

import { UpdateStaffDto } from './dto/update-staff.dto';
import { QueryStaffDto } from './dto/query-staff.dto';
import { CreateStaffWithNewUserDto } from './dto/create-staff-with-new-user.dto';

import { RequireActiveSubscription } from '../entitlements/decorators/require-active-subscription.decorator';
import { AvailabilityQueryDto } from './dto/availability.query.dto';

import { CurrentUser } from '../auth/decorators/current-user.decorator';
import type { AuthenticatedUser } from '../auth/interfaces/authenticated-user.interface';
import { RequirePermissions } from '../auth/decorators/permissions.decorator';
import { PermissionsGuard } from '../auth/guards/permissions.guard';
import { PERMISSION } from '../../rbac/rbac.constants';
import { TenantContextService } from '../../core/tenant-context/tenant-context.service';
import { ActiveTenantGuard } from '../../core/tenant-context/active-tenant.guard';
import { RequireFeature } from '../entitlements/decorators/require-feature.decorator';
import { FeatureKey } from '../entitlements/feature-registry';
import { AllowForPlanReconciliation } from '../subscription-billing/decorators/allow-for-plan-reconciliation.decorator';
import {
  S_ERROR,
  S_STAFF,
  S_STAFF_LIST,
  S_STAFF_WITH_CREDENTIALS,
  S_AVAILABILITY,
} from './staff-api.schemas';

/**
 * Staff domain: profiles (create, list, read, update, activate, delete),
 * assignable roles and permissions, and branch availability.
 *
 * Sub-resources live in their own controllers on the same `staff` prefix and
 * with the same guards: StaffSelfController (`me`), StaffAssignmentsController
 * (services, classifications, branches), StaffSchedulesController (schedules,
 * time off) and StaffPerformanceController (commissions, ratings).
 *
 * Registration order matters and lives in `StaffModule.controllers`: the
 * `me` routes (StaffSelfController) and the static paths on StaffController
 * are mounted before any `:id` route, because Express matches in order.
 * `staff-controllers-order.spec.ts` pins it.
 *
 * Guards: PermissionsGuard (RBAC per handler) + ActiveTenantGuard (clinic must
 * be approved + active). Tenant id is read from TenantContext, never the body.
 */
@ApiTags('Staff')
@ApiBearerAuth('JWT-auth')
@RequireFeature(FeatureKey.STAFF)
@Controller('staff')
@UseGuards(PermissionsGuard, ActiveTenantGuard)
@RequireActiveSubscription()
export class StaffController {
  constructor(
    private readonly staff: StaffService,
    private readonly schedules: StaffScheduleService,
    private readonly ctx: TenantContextService,
  ) {}

  // ───────────────────────────── Profiles ────────────────────────────────── //

  @ApiOperation({
    summary: 'Create a staff member with a brand-new user account',
    description: `
**Protected — requires \`staff.create\`. Clinic must be active.**

The "Create new user" Add Staff Member path: provisions the User account, its
role, and the StaffProfile together, atomically — if any step fails, nothing
is created. Replaces the old two-step "create a user via another screen, copy
its UUID, paste it here" flow.

No password field: a temporary password is generated server-side and
returned **once** in the response (\`temporaryPassword\`) — it cannot be
retrieved again. The same password is also emailed to the new staff member
(best-effort; a delivery failure never fails this request), so sharing it out
of band is a fallback, not the only channel.

**Business rules**
- Email must be unique within the clinic.
- \`roleSlug\` may be any role \`GET /staff/assignable-roles\` returns (the
  tenant's own custom roles or a system role); defaults to \`receptionist\`.
  Founding/platform roles (\`owner\`, \`super_admin\`) and non-staff system
  roles (\`customer\`, \`ai-bot\`) are rejected even if forced directly.
- Pass \`roleSlug: "other"\` with a non-empty \`permissionSlugs\` to instead
  synthesize a tenant-scoped custom role carrying exactly those permissions.
  Every slug must already be a permission the CALLER holds — see
  \`GET /staff/assignable-permissions\`.
- Subject to the plan's \`max_users\` limit.
- Optional \`branchIds\` are validated and assigned in the same transaction.

**Who can call this:** Owner, Manager (\`staff.create\`).
    `.trim(),
  })
  @ApiCreatedResponse({
    description: 'User + staff profile created.',
    schema: S_STAFF_WITH_CREDENTIALS,
  })
  @ApiBadRequestResponse({
    description:
      'Validation failed, primaryBranchId not in branchIds, or roleSlug is "other" with an empty permissionSlugs.',
    schema: S_ERROR,
  })
  @ApiUnauthorizedResponse({
    description: 'Missing or invalid access token.',
    schema: S_ERROR,
  })
  @ApiForbiddenResponse({
    description:
      'Caller lacks `staff.create`, attempted a privileged role, or clinic inactive.',
    schema: S_ERROR,
  })
  @ApiConflictResponse({
    description: 'Email address already exists within this clinic.',
    schema: S_ERROR,
  })
  @ApiUnprocessableEntityResponse({
    description:
      'Plan user limit reached, or a branch was not found in this clinic.',
    schema: S_ERROR,
  })
  @Post('from-new-user')
  @RequirePermissions(PERMISSION.STAFF_CREATE)
  createFromNewUser(
    @Body() dto: CreateStaffWithNewUserDto,
    @CurrentUser('permissions') callerPermissions: string[],
    @CurrentUser('id') actorUserId: string,
  ) {
    return this.staff.createWithNewUser(
      this.ctx.requireTenantId(),
      dto,
      callerPermissions,
      actorUserId,
    );
  }

  @ApiOperation({
    summary: 'List roles assignable to a staff member ("Create new user")',
    description: `
**Protected — requires \`staff.create\`. Clinic must be active.**

Returns the roles this tenant may assign when creating a new staff user:
the tenant's own custom roles plus shared system roles — EXCLUDING founding/
platform roles (\`owner\`, \`super_admin\`) and roles that aren't for human
staff (\`customer\`, \`ai-bot\`). Dynamic: a newly created custom tenant role
appears here automatically, with no code change. The same exclusion is
re-enforced server-side on \`POST /staff/from-new-user\` — this endpoint only
drives the dropdown.

**Who can call this:** Owner, Manager (\`staff.create\`).
    `.trim(),
  })
  @ApiOkResponse({
    description: 'Assignable roles.',
    schema: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          id: { type: 'string', format: 'uuid' },
          slug: { type: 'string', example: 'receptionist' },
          name: { type: 'string', example: 'Receptionist' },
          bookable: {
            type: 'boolean',
            description:
              'True only for doctor/manager (APPOINTMENT_BOOKABLE_STAFF_ROLES) — never a tenant custom role. Lets the Add/Edit Staff dialog default "available for public booking" from the same rule the backend enforces (StaffService.resolveBookableFlag), instead of a hardcoded guess.',
          },
        },
      },
    },
  })
  @ApiUnauthorizedResponse({
    description: 'Missing or invalid access token.',
    schema: S_ERROR,
  })
  @ApiForbiddenResponse({
    description: 'Caller lacks `staff.create`, or clinic inactive.',
    schema: S_ERROR,
  })
  @Get('assignable-roles')
  @RequirePermissions(PERMISSION.STAFF_CREATE)
  findAssignableRoles() {
    return this.staff.findAssignableRoles(this.ctx.requireTenantId());
  }

  @ApiOperation({
    summary:
      'List permissions the caller may grant via the "Other" role ("Create new user")',
    description: `
**Protected — requires \`staff.create\`. Clinic must be active.**

Returns the permission catalogue entries the CALLER themselves currently
holds — always a subset of the full catalogue, never all of it. Backs the
permissions checklist shown when \`roleSlug\` is set to the reserved value
\`"other"\` on \`POST /staff/from-new-user\` / \`PATCH /staff/:id\`: since the
selector only ever offers permissions the caller already has, there is no
way to request one that will be rejected server-side (the same
privilege-escalation guard is re-enforced on the write endpoints
regardless of what the client sends).

**Who can call this:** Owner, Manager (\`staff.create\`).
    `.trim(),
  })
  @ApiOkResponse({
    description: 'Permissions the caller may grant.',
    schema: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          id: { type: 'string', format: 'uuid' },
          slug: { type: 'string', example: 'appointments.read' },
          name: { type: 'string', example: 'Read appointments' },
          module: { type: 'string', nullable: true, example: 'appointments' },
          description: { type: 'string', nullable: true },
          scope: { type: 'string', example: 'tenant' },
          isOwnershipScoped: { type: 'boolean' },
        },
      },
    },
  })
  @ApiUnauthorizedResponse({
    description: 'Missing or invalid access token.',
    schema: S_ERROR,
  })
  @ApiForbiddenResponse({
    description: 'Caller lacks `staff.create`, or clinic inactive.',
    schema: S_ERROR,
  })
  @Get('assignable-permissions')
  @RequirePermissions(PERMISSION.STAFF_CREATE)
  findAssignablePermissions(
    @CurrentUser('permissions') callerPermissions: string[],
  ) {
    return this.staff.findAssignablePermissions(callerPermissions);
  }

  @ApiOperation({
    summary: "Preview a role's full permission set (informational only)",
    description: `
**Protected — requires \`staff.create\`. Clinic must be active.**

Returns the FULL permission set granted by a role from \`GET
/staff/assignable-roles\` — grouped/labelled for the read-only preview shown
under the role selector once a predefined role (Doctor/Manager/Receptionist)
or a tenant custom role is picked, so the clinic owner sees exactly what that
role grants before the employee is created.

Unlike \`GET /staff/assignable-permissions\` (which is filtered to what the
CALLER holds, for the "Other" checklist), this always returns the role's
actual permission set, whoever the caller is — it is a preview, not a grant
selector. Creating the staff member re-resolves and enforces the role's
permissions server-side exactly as today; this endpoint changes nothing
about what gets granted.

**Who can call this:** Owner, Manager (\`staff.create\`).
    `.trim(),
  })
  @ApiParam({
    name: 'roleId',
    description: 'A role id from `GET /staff/assignable-roles`.',
  })
  @ApiOkResponse({
    description: "The role's permissions.",
    schema: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          id: { type: 'string', format: 'uuid' },
          slug: { type: 'string', example: 'appointments.read_own' },
          name: { type: 'string', example: 'Read own appointments' },
          module: { type: 'string', nullable: true, example: 'appointments' },
          description: { type: 'string', nullable: true },
          scope: { type: 'string', example: 'tenant' },
          isOwnershipScoped: { type: 'boolean' },
        },
      },
    },
  })
  @ApiUnauthorizedResponse({
    description: 'Missing or invalid access token.',
    schema: S_ERROR,
  })
  @ApiForbiddenResponse({
    description:
      'Caller lacks `staff.create`, the role cannot be assigned to staff, or clinic inactive.',
    schema: S_ERROR,
  })
  @ApiNotFoundResponse({
    description: 'Role not found or not visible to this tenant.',
    schema: S_ERROR,
  })
  @Get('assignable-roles/:roleId/permissions')
  @RequirePermissions(PERMISSION.STAFF_CREATE)
  findAssignableRolePermissions(
    @Param('roleId', ParseUUIDPipe) roleId: string,
  ) {
    return this.staff.findAssignableRolePermissions(
      roleId,
      this.ctx.requireTenantId(),
    );
  }

  @ApiOperation({
    summary: 'List staff (filtered + paginated)',
    description: `
**Protected — requires \`staff.read\`. Clinic must be active.**

Returns the clinic's staff. Optional filters: \`search\` (title),
\`isAvailable\`, \`branchId\` (resolved via branch assignments), and \`role\`
(the linked account's currently held role slug, e.g. \`doctor\` — backs a
doctor-only staff picker).

**Who can call this:** Owner, Manager, Receptionist (\`staff.read\`).

**Tenant scoping:** Only the caller's clinic staff are returned.
    `.trim(),
  })
  @ApiOkResponse({ description: 'Paginated staff list.', schema: S_STAFF_LIST })
  @ApiUnauthorizedResponse({
    description: 'Missing or invalid access token.',
    schema: S_ERROR,
  })
  @ApiForbiddenResponse({
    description: 'Caller lacks `staff.read`, or clinic inactive.',
    schema: S_ERROR,
  })
  @AllowForPlanReconciliation('employees', 'branches')
  @Get()
  @RequirePermissions(PERMISSION.STAFF_READ)
  findAll(
    @Query() query: QueryStaffDto,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.staff.findAll(this.ctx.requireTenantId(), query, {
      id: user.id,
      permissions: user.permissions,
    });
  }

  @ApiOperation({
    summary: 'Get staff availability by branch and date',
    description: `
**Protected — requires \`staff.read\`. Clinic must be active.**

Returns which staff are bookable at a branch on a date, with concrete time
windows = each staff member's active schedule slots **intersected with the
branch's open working hours**, excluding staff who are not bookable or are
on time off that day.

Used by the booking UI and the WhatsApp availability bot.

**Edge cases:** if the branch has no open working hours for that weekday,
\`open=false\` and \`staff=[]\`.

**Who can call this:** Owner, Manager, Receptionist (\`staff.read\`).
    `.trim(),
  })
  @ApiOkResponse({
    description: 'Computed availability.',
    schema: S_AVAILABILITY,
  })
  @ApiBadRequestResponse({
    description: 'Invalid branchId or date.',
    schema: S_ERROR,
  })
  @ApiUnauthorizedResponse({
    description: 'Missing or invalid access token.',
    schema: S_ERROR,
  })
  @ApiForbiddenResponse({
    description: 'Caller lacks `staff.read`, or clinic inactive.',
    schema: S_ERROR,
  })
  @ApiNotFoundResponse({
    description: 'Branch not found in this clinic.',
    schema: S_ERROR,
  })
  @Get('availability')
  @RequirePermissions(PERMISSION.STAFF_READ)
  availability(@Query() query: AvailabilityQueryDto) {
    return this.schedules.getAvailability(
      this.ctx.requireTenantId(),
      query.branchId,
      query.date,
    );
  }

  @ApiOperation({
    summary: 'Get a staff member by ID',
    description: `
**Protected — requires \`staff.read\`. Clinic must be active.**

Returns the staff profile with its user and assigned services. A profile
from another clinic returns 404 (no cross-tenant leak).

**Who can call this:** Owner, Manager, Receptionist (\`staff.read\`).
    `.trim(),
  })
  @ApiParam({
    name: 'id',
    description: 'Staff profile UUID',
    type: 'string',
    format: 'uuid',
  })
  @ApiOkResponse({ description: 'Staff profile.', schema: S_STAFF })
  @ApiUnauthorizedResponse({
    description: 'Missing or invalid access token.',
    schema: S_ERROR,
  })
  @ApiForbiddenResponse({
    description: 'Caller lacks `staff.read`, or clinic inactive.',
    schema: S_ERROR,
  })
  @ApiNotFoundResponse({
    description: 'Staff member not found.',
    schema: S_ERROR,
  })
  @AllowForPlanReconciliation('employees', 'branches')
  @Get(':id')
  @RequirePermissions(PERMISSION.STAFF_READ)
  findOne(@Param('id', ParseUUIDPipe) id: string) {
    return this.staff.findOne(this.ctx.requireTenantId(), id);
  }

  @ApiOperation({
    summary: 'Update a staff profile',
    description: `
**Protected — requires \`staff.update\`. Clinic must be active.**

Updates mutable profile fields (medical profile, bio, avatar, availability).
\`userId\` is immutable.

**Changing the role:** optionally pass \`roleSlug\` (and \`permissionSlugs\`
when it is the reserved value \`"other"\`) to reassign the linked account's
role — same validation and privilege-escalation guard as
\`POST /staff/from-new-user\`. Omit \`roleSlug\` entirely to leave the role
untouched. Requires \`staff.manage\` in addition to \`staff.update\`, and
refuses to touch an \`owner\`/\`super_admin\` account.

**Who can call this:** Owner, Manager (\`staff.update\`; \`staff.manage\` also
required to change the role).
    `.trim(),
  })
  @ApiParam({
    name: 'id',
    description: 'Staff profile UUID',
    type: 'string',
    format: 'uuid',
  })
  @ApiOkResponse({ description: 'Staff profile updated.', schema: S_STAFF })
  @ApiBadRequestResponse({ description: 'Validation failed.', schema: S_ERROR })
  @ApiUnauthorizedResponse({
    description: 'Missing or invalid access token.',
    schema: S_ERROR,
  })
  @ApiForbiddenResponse({
    description:
      "Caller lacks `staff.update` (or `staff.manage` when changing the role), attempted a privileged role, sent `isMedicalProvider` for the owner's row without being the owner (`OWNER_PROFILE_SELF_ONLY`), or clinic inactive.",
    schema: S_ERROR,
  })
  @ApiNotFoundResponse({
    description: 'Staff member not found.',
    schema: S_ERROR,
  })
  @Patch(':id')
  @RequirePermissions(PERMISSION.STAFF_UPDATE)
  update(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateStaffDto,
    @CurrentUser('permissions') callerPermissions: string[],
    @CurrentUser('id') actorUserId: string,
  ) {
    return this.staff.update(
      this.ctx.requireTenantId(),
      id,
      dto,
      callerPermissions,
      actorUserId,
    );
  }

  @ApiOperation({
    summary: 'Activate a staff member (make bookable)',
    description: `
**Protected — requires \`staff.update\`. Clinic must be active.**

Sets \`is_available_for_booking = true\`. The staff member becomes visible
in availability lookups. Refused (422) for a role that must never be
publicly bookable (e.g. Nurse) — a public-booking exclusion enforced
server-side, not just left off the dashboard picker.

**Who can call this:** Owner, Manager (\`staff.update\`).
    `.trim(),
  })
  @ApiParam({
    name: 'id',
    description: 'Staff profile UUID',
    type: 'string',
    format: 'uuid',
  })
  @ApiOkResponse({ description: 'Staff activated.', schema: S_STAFF })
  @ApiUnauthorizedResponse({
    description: 'Missing or invalid access token.',
    schema: S_ERROR,
  })
  @ApiForbiddenResponse({
    description: 'Caller lacks `staff.update`, or clinic inactive.',
    schema: S_ERROR,
  })
  @ApiNotFoundResponse({
    description: 'Staff member not found.',
    schema: S_ERROR,
  })
  @ApiUnprocessableEntityResponse({
    description: 'This role must never be publicly bookable (e.g. Nurse).',
    schema: S_ERROR,
  })
  @Post(':id/activate')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(PERMISSION.STAFF_UPDATE)
  activate(@Param('id', ParseUUIDPipe) id: string) {
    return this.staff.setAvailability(this.ctx.requireTenantId(), id, true);
  }

  @ApiOperation({
    summary: 'Deactivate a staff member (hide from booking)',
    description: `
**Protected — requires \`staff.update\`. Clinic must be active.**

Sets \`is_available_for_booking = false\`. The record is preserved but the
staff member is excluded from availability/booking. Existing appointments
are unaffected.

**Who can call this:** Owner, Manager (\`staff.update\`).
    `.trim(),
  })
  @ApiParam({
    name: 'id',
    description: 'Staff profile UUID',
    type: 'string',
    format: 'uuid',
  })
  @ApiOkResponse({ description: 'Staff deactivated.', schema: S_STAFF })
  @ApiUnauthorizedResponse({
    description: 'Missing or invalid access token.',
    schema: S_ERROR,
  })
  @ApiForbiddenResponse({
    description: 'Caller lacks `staff.update`, or clinic inactive.',
    schema: S_ERROR,
  })
  @ApiNotFoundResponse({
    description: 'Staff member not found.',
    schema: S_ERROR,
  })
  @Post(':id/deactivate')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(PERMISSION.STAFF_UPDATE)
  deactivate(@Param('id', ParseUUIDPipe) id: string) {
    return this.staff.setAvailability(this.ctx.requireTenantId(), id, false);
  }

  @ApiOperation({
    summary: 'Delete a staff profile (soft)',
    description: `
**Protected — requires \`staff.manage\`. Clinic must be active.**

Soft-deletes the staff profile (sets \`deleted_at\`). Historical
appointments, commissions and ratings are retained.

**Who can call this:** Owner, Manager (\`staff.manage\`).
    `.trim(),
  })
  @ApiParam({
    name: 'id',
    description: 'Staff profile UUID',
    type: 'string',
    format: 'uuid',
  })
  @ApiNoContentResponse({ description: 'Staff profile soft-deleted.' })
  @ApiUnauthorizedResponse({
    description: 'Missing or invalid access token.',
    schema: S_ERROR,
  })
  @ApiForbiddenResponse({
    description: 'Caller lacks `staff.manage`, or clinic inactive.',
    schema: S_ERROR,
  })
  @ApiNotFoundResponse({
    description: 'Staff member not found.',
    schema: S_ERROR,
  })
  @AllowForPlanReconciliation('employees')
  @Delete(':id')
  @HttpCode(HttpStatus.NO_CONTENT)
  @RequirePermissions(PERMISSION.STAFF_MANAGE)
  remove(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser('id') actorId: string,
  ) {
    return this.staff.remove(this.ctx.requireTenantId(), id, actorId);
  }
}
