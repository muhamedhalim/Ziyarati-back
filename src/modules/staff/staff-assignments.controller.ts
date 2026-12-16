import {
  Body,
  Controller,
  Get,
  Param,
  ParseUUIDPipe,
  Put,
  UseGuards,
} from '@nestjs/common';
import {
  ApiBadRequestResponse,
  ApiBearerAuth,
  ApiForbiddenResponse,
  ApiNotFoundResponse,
  ApiOkResponse,
  ApiOperation,
  ApiParam,
  ApiTags,
  ApiUnauthorizedResponse,
  ApiUnprocessableEntityResponse,
} from '@nestjs/swagger';

import { StaffService } from './staff.service';

import { RequireActiveSubscription } from '../entitlements/decorators/require-active-subscription.decorator';
import { AssignServicesDto } from './dto/assign-services.dto';
import { AssignBranchesDto } from './dto/assign-branches.dto';

import { RequirePermissions } from '../auth/decorators/permissions.decorator';
import { PermissionsGuard } from '../auth/guards/permissions.guard';
import { AssignClassificationsDto } from './dto/medical-profile.dto';
import { PERMISSION } from '../../rbac/rbac.constants';
import { TenantContextService } from '../../core/tenant-context/tenant-context.service';
import { ActiveTenantGuard } from '../../core/tenant-context/active-tenant.guard';
import { RequireFeature } from '../entitlements/decorators/require-feature.decorator';
import { FeatureKey } from '../entitlements/feature-registry';
import {
  AllowForPlanReconciliation,
  IsPlanReconciliation,
} from '../subscription-billing/decorators/allow-for-plan-reconciliation.decorator';
import { S_ERROR, S_STAFF } from './staff-api.schemas';

/**
 * Which services, classifications and branches a staff member is assigned to
 * (`/staff/:id/services|classifications|branches`).
 */
@ApiTags('Staff')
@ApiBearerAuth('JWT-auth')
@RequireFeature(FeatureKey.STAFF)
@Controller('staff')
@UseGuards(PermissionsGuard, ActiveTenantGuard)
@RequireActiveSubscription()
export class StaffAssignmentsController {
  constructor(
    private readonly staff: StaffService,
    private readonly ctx: TenantContextService,
  ) {}

  // ─────────────────────── Service / branch mapping ──────────────────────── //

  @ApiOperation({
    summary: 'Set the services a staff member can perform',
    description: `
**Protected — requires \`staff.update\`. Clinic must be active.**

Replaces the staff member's qualified-services set (idempotent). Each
service must belong to the clinic and be **active** — this is the
qualification business-rule hook (extend for licence/skill checks).

**Who can call this:** Owner, Manager (\`staff.update\`).
    `.trim(),
  })
  @ApiParam({
    name: 'id',
    description: 'Staff profile UUID',
    type: 'string',
    format: 'uuid',
  })
  @ApiOkResponse({
    description: 'Services assigned; returns the updated profile.',
    schema: S_STAFF,
  })
  @ApiBadRequestResponse({ description: 'Validation failed.', schema: S_ERROR })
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
    description:
      "A service is inactive, missing, from another clinic, or outside a medical provider's classifications (`PROVIDER_NOT_COMPATIBLE`, reason `CLASSIFICATION_MISMATCH`).",
    schema: S_ERROR,
  })
  @Put(':id/services')
  @RequirePermissions(PERMISSION.STAFF_UPDATE)
  assignServices(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: AssignServicesDto,
  ) {
    return this.staff.assignServices(this.ctx.requireTenantId(), id, dto);
  }

  @ApiOperation({
    summary: 'List the services a staff member can perform',
    description: `**Protected — requires \`staff.read\`. Clinic must be active.** Returns the staff member's assigned services.`,
  })
  @ApiParam({
    name: 'id',
    description: 'Staff profile UUID',
    type: 'string',
    format: 'uuid',
  })
  @ApiOkResponse({ description: 'Assigned services.' })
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
  @Get(':id/services')
  @RequirePermissions(PERMISSION.STAFF_READ)
  listServices(@Param('id', ParseUUIDPipe) id: string) {
    return this.staff.listServices(this.ctx.requireTenantId(), id);
  }

  @ApiOperation({
    summary: "Set a medical provider's classifications",
    description: `**Protected — requires \`staff.update\`. Clinic must be active.** Replace-all. Every id must be a selected category of this clinic; a main classification covers its subs.`,
  })
  @ApiParam({
    name: 'id',
    description: 'Staff profile UUID',
    type: 'string',
    format: 'uuid',
  })
  @ApiOkResponse({
    description: 'Classifications assigned; returns the updated profile.',
    schema: S_STAFF,
  })
  @ApiNotFoundResponse({
    description: 'Staff member not found.',
    schema: S_ERROR,
  })
  @ApiUnprocessableEntityResponse({
    description:
      'MEDICAL_PROFILE_REQUIRED, MEDICAL_PROFILE_NOT_ALLOWED or CATEGORY_NOT_SELECTED (`publicContext.reason`).',
    schema: S_ERROR,
  })
  @Put(':id/classifications')
  @RequirePermissions(PERMISSION.STAFF_UPDATE)
  assignClassifications(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: AssignClassificationsDto,
  ) {
    return this.staff.assignClassifications(
      this.ctx.requireTenantId(),
      id,
      dto,
    );
  }

  @ApiOperation({
    summary: "List a medical provider's classifications",
    description: `**Protected — requires \`staff.read\`. Clinic must be active.**`,
  })
  @ApiParam({
    name: 'id',
    description: 'Staff profile UUID',
    type: 'string',
    format: 'uuid',
  })
  @ApiOkResponse({ description: 'Assigned classifications.' })
  @ApiNotFoundResponse({
    description: 'Staff member not found.',
    schema: S_ERROR,
  })
  @Get(':id/classifications')
  @RequirePermissions(PERMISSION.STAFF_READ)
  listClassifications(@Param('id', ParseUUIDPipe) id: string) {
    return this.staff.listClassifications(this.ctx.requireTenantId(), id);
  }

  @ApiOperation({
    summary: 'Assign a staff member to branches',
    description: `
**Protected — requires \`staff.update\`. Clinic must be active.**

Replaces the staff member's branch assignments (via \`branch_users\`). Each
branch must belong to the clinic. \`primaryBranchId\`, if provided, must be
one of \`branchIds\`.

**Who can call this:** Owner, Manager (\`staff.update\`).
    `.trim(),
  })
  @ApiParam({
    name: 'id',
    description: 'Staff profile UUID',
    type: 'string',
    format: 'uuid',
  })
  @ApiOkResponse({ description: 'Branch assignments updated.' })
  @ApiBadRequestResponse({
    description: 'primaryBranchId not in branchIds, or validation failed.',
    schema: S_ERROR,
  })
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
    description: 'A branch was not found in this clinic.',
    schema: S_ERROR,
  })
  @AllowForPlanReconciliation('branches')
  @Put(':id/branches')
  @RequirePermissions(PERMISSION.STAFF_UPDATE)
  assignBranches(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: AssignBranchesDto,
    @IsPlanReconciliation() reconciling: boolean,
  ) {
    return this.staff.assignBranches(this.ctx.requireTenantId(), id, dto, {
      removalOnly: reconciling,
    });
  }

  @ApiOperation({
    summary: 'List the branches a staff member is assigned to',
    description: `**Protected — requires \`staff.read\`. Clinic must be active.** Returns the staff member's branch assignments.`,
  })
  @ApiParam({
    name: 'id',
    description: 'Staff profile UUID',
    type: 'string',
    format: 'uuid',
  })
  @ApiOkResponse({ description: 'Branch assignments.' })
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
  @Get(':id/branches')
  @RequirePermissions(PERMISSION.STAFF_READ)
  listBranches(@Param('id', ParseUUIDPipe) id: string) {
    return this.staff.listBranches(this.ctx.requireTenantId(), id);
  }
}
