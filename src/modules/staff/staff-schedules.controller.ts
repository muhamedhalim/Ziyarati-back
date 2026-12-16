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
} from '@nestjs/swagger';

import { StaffScheduleService } from './staff-schedule.service';
import { StaffTimeOffService } from './staff-time-off.service';

import { RequireActiveSubscription } from '../entitlements/decorators/require-active-subscription.decorator';
import { CreateScheduleDto } from './dto/create-schedule.dto';
import { UpdateScheduleDto } from './dto/update-schedule.dto';
import { CreateTimeOffDto } from './dto/create-time-off.dto';

import { RequirePermissions } from '../auth/decorators/permissions.decorator';
import { PermissionsGuard } from '../auth/guards/permissions.guard';
import { PERMISSION } from '../../rbac/rbac.constants';
import { TenantContextService } from '../../core/tenant-context/tenant-context.service';
import { ActiveTenantGuard } from '../../core/tenant-context/active-tenant.guard';
import { RequireFeature } from '../entitlements/decorators/require-feature.decorator';
import { FeatureKey } from '../entitlements/feature-registry';
import { S_ERROR, S_SCHEDULE, S_TIME_OFF } from './staff-api.schemas';

/**
 * A staff member's weekly schedules and time off
 * (`/staff/:id/schedules`, `/staff/:id/time-off`).
 */
@ApiTags('Staff')
@ApiBearerAuth('JWT-auth')
@RequireFeature(FeatureKey.STAFF)
@Controller('staff')
@UseGuards(PermissionsGuard, ActiveTenantGuard)
@RequireActiveSubscription()
export class StaffSchedulesController {
  constructor(
    private readonly schedules: StaffScheduleService,
    private readonly timeOff: StaffTimeOffService,
    private readonly ctx: TenantContextService,
  ) {}

  // ─────────────────────────── Schedules ─────────────────────────────────── //

  @ApiOperation({
    summary: 'Add a weekly schedule slot for a staff member',
    description: `
**Protected — requires \`staff.schedule.manage\`. Clinic must be active.**

Creates one recurring weekly availability slot (per branch, per weekday).
Multiple slots per day are allowed (split shifts). **Overlapping active
slots on the same day are rejected (409).**

**Validation:** \`endTime\` must be after \`startTime\`; times are 24h \`HH:MM\`;
\`dayOfWeek\` is 0–6.

**Who can call this:** Owner, Manager (\`staff.schedule.manage\`).
    `.trim(),
  })
  @ApiParam({
    name: 'id',
    description: 'Staff profile UUID',
    type: 'string',
    format: 'uuid',
  })
  @ApiCreatedResponse({
    description: 'Schedule slot created.',
    schema: S_SCHEDULE,
  })
  @ApiBadRequestResponse({
    description: 'Validation failed or end ≤ start.',
    schema: S_ERROR,
  })
  @ApiUnauthorizedResponse({
    description: 'Missing or invalid access token.',
    schema: S_ERROR,
  })
  @ApiForbiddenResponse({
    description: 'Caller lacks `staff.schedule.manage`, or clinic inactive.',
    schema: S_ERROR,
  })
  @ApiNotFoundResponse({
    description: 'Staff member or branch not found.',
    schema: S_ERROR,
  })
  @ApiConflictResponse({
    description: 'Slot overlaps an existing active slot that day.',
    schema: S_ERROR,
  })
  @Post(':id/schedules')
  @RequirePermissions(PERMISSION.STAFF_SCHEDULE_MANAGE)
  createSchedule(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: CreateScheduleDto,
  ) {
    return this.schedules.createSchedule(this.ctx.requireTenantId(), id, dto);
  }

  @ApiOperation({
    summary: "List a staff member's weekly schedule",
    description: `**Protected — requires \`staff.read\`. Clinic must be active.** Returns all schedule slots ordered by weekday then start time.`,
  })
  @ApiParam({
    name: 'id',
    description: 'Staff profile UUID',
    type: 'string',
    format: 'uuid',
  })
  @ApiOkResponse({
    description: 'Schedule slots.',
    schema: { type: 'array', items: S_SCHEDULE },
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
    description: 'Staff member not found.',
    schema: S_ERROR,
  })
  @Get(':id/schedules')
  @RequirePermissions(PERMISSION.STAFF_READ)
  listSchedules(@Param('id', ParseUUIDPipe) id: string) {
    return this.schedules.listSchedules(this.ctx.requireTenantId(), id);
  }

  @ApiOperation({
    summary: 'Update a schedule slot',
    description: `
**Protected — requires \`staff.schedule.manage\`. Clinic must be active.**

Partially updates a slot. The merged result is re-validated for time order
and (if active) overlap with the staff member's other slots that day.

**Who can call this:** Owner, Manager (\`staff.schedule.manage\`).
    `.trim(),
  })
  @ApiParam({
    name: 'id',
    description: 'Staff profile UUID',
    type: 'string',
    format: 'uuid',
  })
  @ApiParam({
    name: 'scheduleId',
    description: 'Schedule slot UUID',
    type: 'string',
    format: 'uuid',
  })
  @ApiOkResponse({ description: 'Schedule slot updated.', schema: S_SCHEDULE })
  @ApiBadRequestResponse({
    description: 'Validation failed or end ≤ start.',
    schema: S_ERROR,
  })
  @ApiUnauthorizedResponse({
    description: 'Missing or invalid access token.',
    schema: S_ERROR,
  })
  @ApiForbiddenResponse({
    description: 'Caller lacks `staff.schedule.manage`, or clinic inactive.',
    schema: S_ERROR,
  })
  @ApiNotFoundResponse({
    description: 'Staff member, schedule, or branch not found.',
    schema: S_ERROR,
  })
  @ApiConflictResponse({
    description: 'Updated slot overlaps an existing active slot.',
    schema: S_ERROR,
  })
  @Patch(':id/schedules/:scheduleId')
  @RequirePermissions(PERMISSION.STAFF_SCHEDULE_MANAGE)
  updateSchedule(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('scheduleId', ParseUUIDPipe) scheduleId: string,
    @Body() dto: UpdateScheduleDto,
  ) {
    return this.schedules.updateSchedule(
      this.ctx.requireTenantId(),
      id,
      scheduleId,
      dto,
    );
  }

  @ApiOperation({
    summary: 'Delete a schedule slot',
    description: `**Protected — requires \`staff.schedule.manage\`. Clinic must be active.** Permanently removes a recurring slot.`,
  })
  @ApiParam({
    name: 'id',
    description: 'Staff profile UUID',
    type: 'string',
    format: 'uuid',
  })
  @ApiParam({
    name: 'scheduleId',
    description: 'Schedule slot UUID',
    type: 'string',
    format: 'uuid',
  })
  @ApiNoContentResponse({ description: 'Schedule slot deleted.' })
  @ApiUnauthorizedResponse({
    description: 'Missing or invalid access token.',
    schema: S_ERROR,
  })
  @ApiForbiddenResponse({
    description: 'Caller lacks `staff.schedule.manage`, or clinic inactive.',
    schema: S_ERROR,
  })
  @ApiNotFoundResponse({
    description: 'Staff member or schedule not found.',
    schema: S_ERROR,
  })
  @Delete(':id/schedules/:scheduleId')
  @HttpCode(HttpStatus.NO_CONTENT)
  @RequirePermissions(PERMISSION.STAFF_SCHEDULE_MANAGE)
  removeSchedule(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('scheduleId', ParseUUIDPipe) scheduleId: string,
  ) {
    return this.schedules.removeSchedule(
      this.ctx.requireTenantId(),
      id,
      scheduleId,
    );
  }

  // ─────────────────────────── Time off ──────────────────────────────────── //

  @ApiOperation({
    summary: 'Record time off for a staff member',
    description: `
**Protected — requires \`staff.timeoff.manage\`. Clinic must be active.**

Records a block of time off (vacation / sick leave / admin entry).

**⚠️ Schema note:** the finalized \`staff_time_off\` table has only
\`start_date / end_date / reason\` — there is **no status/approved_by column**.
Honoring the "do not change the schema" constraint, a created record is an
EFFECTIVE absence (it removes the staff from availability for those dates).
A pending→approved→rejected workflow would require a migration and is out
of scope; this endpoint therefore both "requests" and commits the leave.

**Validation:** \`endDate\` ≥ \`startDate\`.

**Who can call this:** Owner, Manager (\`staff.timeoff.manage\`).
    `.trim(),
  })
  @ApiParam({
    name: 'id',
    description: 'Staff profile UUID',
    type: 'string',
    format: 'uuid',
  })
  @ApiCreatedResponse({ description: 'Time off recorded.', schema: S_TIME_OFF })
  @ApiBadRequestResponse({
    description: 'endDate before startDate, or validation failed.',
    schema: S_ERROR,
  })
  @ApiUnauthorizedResponse({
    description: 'Missing or invalid access token.',
    schema: S_ERROR,
  })
  @ApiForbiddenResponse({
    description: 'Caller lacks `staff.timeoff.manage`, or clinic inactive.',
    schema: S_ERROR,
  })
  @ApiNotFoundResponse({
    description: 'Staff member not found.',
    schema: S_ERROR,
  })
  @Post(':id/time-off')
  @RequirePermissions(PERMISSION.STAFF_TIMEOFF_MANAGE)
  createTimeOff(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: CreateTimeOffDto,
  ) {
    return this.timeOff.create(this.ctx.requireTenantId(), id, dto);
  }

  @ApiOperation({
    summary: "List a staff member's time off",
    description: `**Protected — requires \`staff.read\`. Clinic must be active.** Returns time-off records, most recent first.`,
  })
  @ApiParam({
    name: 'id',
    description: 'Staff profile UUID',
    type: 'string',
    format: 'uuid',
  })
  @ApiOkResponse({
    description: 'Time-off records.',
    schema: { type: 'array', items: S_TIME_OFF },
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
    description: 'Staff member not found.',
    schema: S_ERROR,
  })
  @Get(':id/time-off')
  @RequirePermissions(PERMISSION.STAFF_READ)
  listTimeOff(@Param('id', ParseUUIDPipe) id: string) {
    return this.timeOff.list(this.ctx.requireTenantId(), id);
  }

  @ApiOperation({
    summary: 'Delete a time-off record',
    description: `**Protected — requires \`staff.timeoff.manage\`. Clinic must be active.** Removes a time-off block (e.g. a cancelled vacation).`,
  })
  @ApiParam({
    name: 'id',
    description: 'Staff profile UUID',
    type: 'string',
    format: 'uuid',
  })
  @ApiParam({
    name: 'timeOffId',
    description: 'Time-off record UUID',
    type: 'string',
    format: 'uuid',
  })
  @ApiNoContentResponse({ description: 'Time-off record deleted.' })
  @ApiUnauthorizedResponse({
    description: 'Missing or invalid access token.',
    schema: S_ERROR,
  })
  @ApiForbiddenResponse({
    description: 'Caller lacks `staff.timeoff.manage`, or clinic inactive.',
    schema: S_ERROR,
  })
  @ApiNotFoundResponse({
    description: 'Staff member or time-off record not found.',
    schema: S_ERROR,
  })
  @Delete(':id/time-off/:timeOffId')
  @HttpCode(HttpStatus.NO_CONTENT)
  @RequirePermissions(PERMISSION.STAFF_TIMEOFF_MANAGE)
  removeTimeOff(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('timeOffId', ParseUUIDPipe) timeOffId: string,
  ) {
    return this.timeOff.remove(this.ctx.requireTenantId(), id, timeOffId);
  }
}
