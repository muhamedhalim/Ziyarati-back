import {
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';

import { requireIdempotencyKey } from '../../../common/http/idempotency-key';
import { ActiveTenantGuard } from '../../../core/tenant-context/active-tenant.guard';
import { TenantContextService } from '../../../core/tenant-context/tenant-context.service';
import { PERMISSION } from '../../../rbac/rbac.constants';
import { CurrentUser } from '../../auth/decorators/current-user.decorator';
import { RequirePermissions } from '../../auth/decorators/permissions.decorator';
import { PermissionsGuard } from '../../auth/guards/permissions.guard';
import type { AuthenticatedUser } from '../../auth/interfaces/authenticated-user.interface';
import { RequireActiveSubscription } from '../../subscription-billing/decorators/require-active-subscription.decorator';
import { RequireFeature } from '../../subscription-billing/decorators/require-feature.decorator';
import { FeatureKey } from '../../subscription-billing/feature-registry';
import { CompensationAdjustmentsService } from './compensation-adjustments.service';
import { CompensationAgreementsService } from './compensation-agreements.service';
import { CompensationLedgerService } from './compensation-ledger.service';
import { CompensationPayoutsService } from './compensation-payouts.service';
import {
  CompensationAdjustmentDto,
  CompensationOpeningBalanceDto,
  CreateAgreementDto,
  DecidePayoutDto,
  QueryAgreementsDto,
  QueryBalancesDto,
  QueryPayoutsDto,
  QueryStatementDto,
  RequestPayoutDto,
} from './dto/compensation.dto';

/**
 * Doctor compensation (spec 018, contracts/api.md §5). Tenant from context only;
 * a doctor id of another clinic is a 404. Compensation is clinic-level: these
 * routes are not branch-scoped (the Owner and Manager see every doctor), and the
 * branch manager only ever sees compensation TOTALS through the Financial tab
 * (OD-13). Every write that changes money or financial state requires the
 * `Idempotency-Key` header.
 */
@ApiTags('Compensation')
@ApiBearerAuth('JWT-auth')
@RequireFeature(FeatureKey.PAYMENTS)
@Controller('compensation')
@UseGuards(PermissionsGuard, ActiveTenantGuard)
@RequireActiveSubscription()
export class CompensationController {
  constructor(
    private readonly ctx: TenantContextService,
    private readonly agreements: CompensationAgreementsService,
    private readonly ledger: CompensationLedgerService,
    private readonly adjustments: CompensationAdjustmentsService,
    private readonly payouts: CompensationPayoutsService,
  ) {}

  // ── agreements ────────────────────────────────────────────────────────── //

  @ApiOperation({
    summary: 'Agreement versions (all, or one doctor), the current one marked',
  })
  @Get('agreements')
  @RequirePermissions(PERMISSION.COMPENSATION_READ)
  listAgreements(@Query() dto: QueryAgreementsDto) {
    return this.agreements.list(this.ctx.requireTenantId(), dto);
  }

  @ApiOperation({
    summary: 'Create a new agreement version (effective today or later)',
  })
  @Post('agreements')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(PERMISSION.COMPENSATION_MANAGE)
  createAgreement(
    @Body() dto: CreateAgreementDto,
    @Headers('idempotency-key') key: string | undefined,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.agreements.create(this.ctx.requireTenantId(), dto, {
      key: requireIdempotencyKey(key),
      actorId: user?.id ?? null,
    });
  }

  // ── balances and statements ───────────────────────────────────────────── //

  @ApiOperation({ summary: 'Pending balance per doctor' })
  @Get('balances')
  @RequirePermissions(PERMISSION.COMPENSATION_READ)
  balances(@Query() dto: QueryBalancesDto) {
    return this.ledger.balances(this.ctx.requireTenantId(), dto.asOf);
  }

  @ApiOperation({ summary: 'A doctor statement for a period' })
  @Get('statements/:staffId')
  @RequirePermissions(PERMISSION.COMPENSATION_READ)
  statement(
    @Param('staffId', ParseUUIDPipe) staffId: string,
    @Query() dto: QueryStatementDto,
  ) {
    return this.ledger.statement(this.ctx.requireTenantId(), staffId, dto);
  }

  // ── adjustments and opening balances ──────────────────────────────────── //

  @ApiOperation({ summary: 'Record a manual adjustment (reason required)' })
  @Post('adjustments')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(PERMISSION.COMPENSATION_MANAGE)
  adjust(
    @Body() dto: CompensationAdjustmentDto,
    @Headers('idempotency-key') key: string | undefined,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.adjustments.adjust(this.ctx.requireTenantId(), dto, {
      key: requireIdempotencyKey(key),
      actorId: user?.id ?? null,
    });
  }

  @ApiOperation({
    summary:
      'Enter a doctor opening balance (once, before the first month close)',
  })
  @Post('opening-balances')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(PERMISSION.TREASURY_OPENING_SET)
  opening(
    @Body() dto: CompensationOpeningBalanceDto,
    @Headers('idempotency-key') key: string | undefined,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    requireIdempotencyKey(key);
    return this.adjustments.setOpening(this.ctx.requireTenantId(), dto, {
      actorId: user?.id ?? null,
    });
  }

  // ── payouts ───────────────────────────────────────────────────────────── //

  @ApiOperation({ summary: 'Payout requests and executed payouts' })
  @Get('payouts')
  @RequirePermissions(PERMISSION.COMPENSATION_READ)
  listPayouts(@Query() dto: QueryPayoutsDto) {
    return this.payouts.list(this.ctx.requireTenantId(), dto);
  }

  @ApiOperation({
    summary:
      'Prepare a payout request (pays nothing until the Owner executes it)',
  })
  @Post('payouts')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(PERMISSION.COMPENSATION_PAYOUT_REQUEST)
  requestPayout(
    @Body() dto: RequestPayoutDto,
    @Headers('idempotency-key') key: string | undefined,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.payouts.request(this.ctx.requireTenantId(), dto, {
      key: requireIdempotencyKey(key),
      actorId: user?.id ?? null,
    });
  }

  @ApiOperation({ summary: 'Execute a payout request (Owner)' })
  @Post('payouts/:id/execute')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(PERMISSION.COMPENSATION_PAYOUT_EXECUTE)
  executePayout(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: DecidePayoutDto,
    @Headers('idempotency-key') key: string | undefined,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    requireIdempotencyKey(key);
    return this.payouts.execute(this.ctx.requireTenantId(), id, dto, {
      actorId: user?.id ?? null,
    });
  }

  @ApiOperation({ summary: 'Reject a payout request (reason required)' })
  @Post('payouts/:id/reject')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(PERMISSION.COMPENSATION_PAYOUT_EXECUTE)
  rejectPayout(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: DecidePayoutDto,
    @Headers('idempotency-key') key: string | undefined,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    requireIdempotencyKey(key);
    return this.payouts.reject(this.ctx.requireTenantId(), id, dto, {
      actorId: user?.id ?? null,
    });
  }
}
