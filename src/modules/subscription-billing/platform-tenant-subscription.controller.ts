import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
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
import {
  AdminAssignSubscriptionDto,
  AdminCancelSubscriptionDto,
  AdminChangePlanDto,
  AdminExtendTrialDto,
  AdminReasonDto,
  AdminRenewSubscriptionDto,
} from './dto/admin-subscription.dto';
import { PlatformSubscriptionAdminService } from './platform-subscription-admin.service';

/**
 * PLATFORM-ONLY management of ONE clinic's subscription and free trial (super
 * admin; subscription audit 2026-11-11, SUB-07). Every mutation needs a reason,
 * a fresh second-factor code (`MfaStepUpGuard`, when enabled) and leaves an
 * audit row; every one answers with the clinic's refreshed overview, including
 * which actions are still allowed.
 *
 * The clinic id comes from the URL — legitimate here, because the caller is a
 * super admin acting on a clinic, never a tenant principal.
 */
@ApiTags('Platform Billing (Super Admin)')
@ApiBearerAuth('JWT-auth')
@Controller('platform/billing/tenants/:tenantId')
@UseGuards(RolesGuard)
@Roles(ROLE.SUPER_ADMIN)
export class PlatformTenantSubscriptionController {
  constructor(
    private readonly admin: PlatformSubscriptionAdminService,
    private readonly ctx: TenantContextService,
  ) {}

  @ApiOperation({
    summary:
      "A clinic's subscription, trial, access verdict and allowed actions",
  })
  @ApiOkResponse({ description: 'The clinic overview.' })
  @Get('subscription')
  overview(@Param('tenantId', ParseUUIDPipe) tenantId: string) {
    return this.admin.getOverview(tenantId);
  }

  @ApiOperation({
    summary: 'Assign a plan to a clinic that has no subscription',
    description:
      'For a clinic that paid outside the system or is owed access. ACTIVE at once, no invoice, no auto-renew unless asked; closes a running free trial. 409 when the clinic already has a subscription.',
  })
  @Post('subscription/assign')
  @UseGuards(MfaStepUpGuard)
  @HttpCode(HttpStatus.OK)
  assign(
    @Param('tenantId', ParseUUIDPipe) tenantId: string,
    @Body() dto: AdminAssignSubscriptionDto,
  ) {
    return this.admin.assign(tenantId, dto, this.ctx.getUser()?.id);
  }

  @ApiOperation({
    summary: "Switch a clinic's plan now, free of charge",
    description:
      'Keeps the current term (no proration), drops a scheduled downgrade and voids an unpaid renewal invoice priced for the old plan. 409 while a payment is in progress.',
  })
  @Post('subscription/change-plan')
  @UseGuards(MfaStepUpGuard)
  @HttpCode(HttpStatus.OK)
  changePlan(
    @Param('tenantId', ParseUUIDPipe) tenantId: string,
    @Body() dto: AdminChangePlanDto,
  ) {
    return this.admin.changePlan(tenantId, dto, this.ctx.getUser()?.id);
  }

  @ApiOperation({
    summary: "Extend or restart a clinic's term",
    description:
      'A running subscription gets time added at its end; an overdue, lapsed or payment-pending one gets a fresh term from now and becomes ACTIVE.',
  })
  @Post('subscription/renew')
  @UseGuards(MfaStepUpGuard)
  @HttpCode(HttpStatus.OK)
  renew(
    @Param('tenantId', ParseUUIDPipe) tenantId: string,
    @Body() dto: AdminRenewSubscriptionDto,
  ) {
    return this.admin.renew(tenantId, dto, this.ctx.getUser()?.id);
  }

  @ApiOperation({
    summary: "Cancel a clinic's subscription",
    description:
      'Immediately or at period end — the same rules as the clinic cancelling its own subscription.',
  })
  @Post('subscription/cancel')
  @UseGuards(MfaStepUpGuard)
  @HttpCode(HttpStatus.OK)
  cancel(
    @Param('tenantId', ParseUUIDPipe) tenantId: string,
    @Body() dto: AdminCancelSubscriptionDto,
  ) {
    return this.admin.cancel(tenantId, dto, this.ctx.getUser()?.id);
  }

  @ApiOperation({
    summary: "Suspend a clinic's subscription (blocks access, keeps the term)",
  })
  @Post('subscription/suspend')
  @UseGuards(MfaStepUpGuard)
  @HttpCode(HttpStatus.OK)
  suspend(
    @Param('tenantId', ParseUUIDPipe) tenantId: string,
    @Body() dto: AdminReasonDto,
  ) {
    return this.admin.suspend(tenantId, dto, this.ctx.getUser()?.id);
  }

  @ApiOperation({ summary: 'Lift a subscription suspension' })
  @Post('subscription/unsuspend')
  @UseGuards(MfaStepUpGuard)
  @HttpCode(HttpStatus.OK)
  unsuspend(
    @Param('tenantId', ParseUUIDPipe) tenantId: string,
    @Body() dto: AdminReasonDto,
  ) {
    return this.admin.unsuspend(tenantId, dto, this.ctx.getUser()?.id);
  }

  @ApiOperation({
    summary: "Extend a clinic's free trial",
    description:
      'Adds whole days to the clinic trial (from now when it already ended or never existed). Only for an approved clinic with no subscription.',
  })
  @Post('trial/extend')
  @UseGuards(MfaStepUpGuard)
  @HttpCode(HttpStatus.OK)
  extendTrial(
    @Param('tenantId', ParseUUIDPipe) tenantId: string,
    @Body() dto: AdminExtendTrialDto,
  ) {
    return this.admin.extendTrial(tenantId, dto, this.ctx.getUser()?.id);
  }
}
