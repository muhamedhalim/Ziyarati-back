import {
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';

import { requireIdempotencyKey } from '../../common/http/idempotency-key';
import { BranchScopeService } from '../../core/branch-scope/branch-scope.service';
import { ActiveTenantGuard } from '../../core/tenant-context/active-tenant.guard';
import { TenantContextService } from '../../core/tenant-context/tenant-context.service';
import { PERMISSION } from '../../rbac/rbac.constants';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { RequirePermissions } from '../auth/decorators/permissions.decorator';
import { RequireAnyPermission } from '../auth/decorators/require-any-permission.decorator';
import { PermissionsGuard } from '../auth/guards/permissions.guard';
import type { AuthenticatedUser } from '../auth/interfaces/authenticated-user.interface';
import { RequireActiveSubscription } from '../entitlements/decorators/require-active-subscription.decorator';
import { RequireFeature } from '../entitlements/decorators/require-feature.decorator';
import { FeatureKey } from '../entitlements/feature-registry';
import {
  CashClosePreviewDto,
  CreateTreasuryAccountDto,
  DecideAdjustmentDto,
  MatchMovementDto,
  OpeningBalanceDto,
  ProposeAdjustmentDto,
  QueryAdjustmentsDto,
  QueryCashClosingsDto,
  QueryClearingOpeningsDto,
  QueryReconciliationDto,
  QueryTreasuryAccountsDto,
  QueryTreasuryMovementsDto,
  RecalculateClearingOpeningDto,
  SubmitCashCloseDto,
  TransferDto,
  UpdateTreasuryAccountDto,
} from './dto/treasury.dto';
import { CashClosingService } from './cash-closing.service';
import { CashShiftService } from './cash-shift.service';
import {
  CloseCashShiftDto,
  OpenCashShiftDto,
  QueryCashShiftsDto,
  RecordCashShiftVarianceDto,
} from './dto/cash-shift.dto';
import { TreasuryAccountsService } from './treasury-accounts.service';
import { TreasuryAdjustmentsService } from './treasury-adjustments.service';
import { TreasuryQueryService } from './treasury-query.service';
import { TreasuryReconciliationService } from './treasury-reconciliation.service';
import { TreasuryTransfersService } from './treasury-transfers.service';

/**
 * Treasury: where the clinic's money is (spec 018, contracts/api.md §4). Tenant
 * from context only; cash boxes and branch-attached accounts are branch-scoped
 * (a record out of scope is a 404, never a 403). Every write that changes money
 * or financial state requires the `Idempotency-Key` header.
 */
@ApiTags('Treasury')
@ApiBearerAuth('JWT-auth')
@RequireFeature(FeatureKey.PAYMENTS)
@Controller('treasury')
@UseGuards(PermissionsGuard, ActiveTenantGuard)
@RequireActiveSubscription()
export class TreasuryController {
  constructor(
    private readonly ctx: TenantContextService,
    private readonly branchScope: BranchScopeService,
    private readonly query: TreasuryQueryService,
    private readonly accounts: TreasuryAccountsService,
    private readonly transfers: TreasuryTransfersService,
    private readonly adjustments: TreasuryAdjustmentsService,
    private readonly reconciliation: TreasuryReconciliationService,
    private readonly cashClosings: CashClosingService,
    private readonly cashShifts: CashShiftService,
  ) {}

  private scope(tenantId: string) {
    return this.branchScope.resolveCurrent(tenantId);
  }

  // ── accounts ──────────────────────────────────────────────────────────── //

  @ApiOperation({
    summary:
      'Accounts with balances (a cash-close submitter sees their own branches cash boxes only)',
  })
  @Get('accounts')
  @RequireAnyPermission(PERMISSION.TREASURY_READ, PERMISSION.CASH_CLOSE_SUBMIT)
  list(
    @Query() dto: QueryTreasuryAccountsDto,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.query.accounts(this.ctx.requireTenantId(), user, dto);
  }

  @ApiOperation({ summary: 'Create a bank account' })
  @Post('accounts')
  @RequirePermissions(PERMISSION.TREASURY_MANAGE)
  async create(@Body() dto: CreateTreasuryAccountDto) {
    const tenantId = this.ctx.requireTenantId();
    return this.accounts.create(tenantId, dto, await this.scope(tenantId));
  }

  @ApiOperation({ summary: 'Rename an account' })
  @Patch('accounts/:id')
  @RequirePermissions(PERMISSION.TREASURY_MANAGE)
  update(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateTreasuryAccountDto,
  ) {
    return this.accounts.update(this.ctx.requireTenantId(), id, dto);
  }

  @ApiOperation({ summary: 'Archive a bank account (zero balance only)' })
  @Post('accounts/:id/archive')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(PERMISSION.TREASURY_MANAGE)
  archive(@Param('id', ParseUUIDPipe) id: string) {
    return this.accounts.archive(this.ctx.requireTenantId(), id);
  }

  @ApiOperation({ summary: 'Movements of an account' })
  @Get('accounts/:id/movements')
  @RequirePermissions(PERMISSION.TREASURY_READ)
  movements(
    @Param('id', ParseUUIDPipe) id: string,
    @Query() dto: QueryTreasuryMovementsDto,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.query.movements(this.ctx.requireTenantId(), user, id, dto);
  }

  // ── transfers and opening balances ────────────────────────────────────── //

  @ApiOperation({ summary: 'Transfer between two accounts' })
  @Post('transfers')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(PERMISSION.TREASURY_MANAGE)
  async transfer(
    @Body() dto: TransferDto,
    @Headers('idempotency-key') key: string | undefined,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    const tenantId = this.ctx.requireTenantId();
    return this.transfers.transfer(tenantId, dto, {
      key: requireIdempotencyKey(key),
      actorId: user?.id ?? null,
      scope: await this.scope(tenantId),
    });
  }

  @ApiOperation({ summary: 'Enter an account opening balance (once)' })
  @Post('opening-balances')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(PERMISSION.TREASURY_OPENING_SET)
  async opening(
    @Body() dto: OpeningBalanceDto,
    @Headers('idempotency-key') key: string | undefined,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    const tenantId = this.ctx.requireTenantId();
    return this.accounts.setOpening(tenantId, dto, {
      key: requireIdempotencyKey(key),
      actorId: user?.id ?? null,
      scope: await this.scope(tenantId),
    });
  }

  @ApiOperation({
    summary: 'The calculated gateway-clearing opening per currency',
  })
  @Get('clearing-openings')
  @RequirePermissions(PERMISSION.TREASURY_READ)
  clearingOpenings(
    @Query() dto: QueryClearingOpeningsDto,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.query.clearingOpenings(this.ctx.requireTenantId(), user, dto);
  }

  @ApiOperation({ summary: 'Recalculate a rejected clearing opening' })
  @Post('clearing-openings/recalculate')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(PERMISSION.TREASURY_OPENING_SET)
  recalculate(
    @Body() dto: RecalculateClearingOpeningDto,
    @Headers('idempotency-key') key: string | undefined,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.accounts.recalculateClearingOpening(
      this.ctx.requireTenantId(),
      dto.currency,
      { key: requireIdempotencyKey(key), actorId: user?.id ?? null },
    );
  }

  // ── adjustments ───────────────────────────────────────────────────────── //

  @ApiOperation({ summary: 'Adjustments (proposed, approved, rejected)' })
  @Get('adjustments')
  @RequirePermissions(PERMISSION.TREASURY_READ)
  async listAdjustments(@Query() dto: QueryAdjustmentsDto) {
    const tenantId = this.ctx.requireTenantId();
    return this.adjustments.list(tenantId, await this.scope(tenantId), dto);
  }

  @ApiOperation({ summary: 'Propose a balance adjustment' })
  @Post('adjustments')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(PERMISSION.TREASURY_ADJUST_PROPOSE)
  async propose(
    @Body() dto: ProposeAdjustmentDto,
    @Headers('idempotency-key') key: string | undefined,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    const tenantId = this.ctx.requireTenantId();
    return this.adjustments.propose(tenantId, dto, {
      key: requireIdempotencyKey(key),
      actorId: user?.id ?? null,
      scope: await this.scope(tenantId),
    });
  }

  @ApiOperation({
    summary: 'Approve a proposed adjustment (posts the movement)',
  })
  @Post('adjustments/:id/approve')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(PERMISSION.TREASURY_ADJUST_APPROVE)
  async approve(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: DecideAdjustmentDto,
    @Headers('idempotency-key') key: string | undefined,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    requireIdempotencyKey(key);
    const tenantId = this.ctx.requireTenantId();
    return this.adjustments.approve(tenantId, id, dto, {
      actorId: user?.id ?? null,
      scope: await this.scope(tenantId),
    });
  }

  @ApiOperation({ summary: 'Reject a proposed adjustment (reason required)' })
  @Post('adjustments/:id/reject')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(PERMISSION.TREASURY_ADJUST_APPROVE)
  async reject(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: DecideAdjustmentDto,
    @Headers('idempotency-key') key: string | undefined,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    requireIdempotencyKey(key);
    const tenantId = this.ctx.requireTenantId();
    return this.adjustments.reject(tenantId, id, dto, {
      actorId: user?.id ?? null,
      scope: await this.scope(tenantId),
    });
  }

  // ── daily cash close ──────────────────────────────────────────────────── //

  @ApiOperation({ summary: 'Cash closes, and the days with cash but no close' })
  @Get('cash-closings')
  @RequireAnyPermission(PERMISSION.TREASURY_READ, PERMISSION.CASH_CLOSE_SUBMIT)
  listCashClosings(
    @Query() dto: QueryCashClosingsDto,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.cashClosings.list(this.ctx.requireTenantId(), user, dto);
  }

  @ApiOperation({
    summary: 'Expected cash for a box and date (server-computed)',
  })
  @Get('cash-closings/preview')
  @RequireAnyPermission(PERMISSION.TREASURY_READ, PERMISSION.CASH_CLOSE_SUBMIT)
  previewCashClose(
    @Query() dto: CashClosePreviewDto,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.cashClosings.preview(this.ctx.requireTenantId(), user, dto);
  }

  @ApiOperation({ summary: 'Submit the count of a cash box for a business date' })
  @Post('cash-closings')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(PERMISSION.CASH_CLOSE_SUBMIT)
  submitCashClose(
    @Body() dto: SubmitCashCloseDto,
    @Headers('idempotency-key') key: string | undefined,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.cashClosings.submit(this.ctx.requireTenantId(), dto, {
      key: requireIdempotencyKey(key),
      user,
    });
  }

  @ApiOperation({ summary: 'Approve a submitted close (posts the difference)' })
  @Post('cash-closings/:id/approve')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(PERMISSION.TREASURY_ADJUST_APPROVE)
  approveCashClose(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: DecideAdjustmentDto,
    @Headers('idempotency-key') key: string | undefined,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    requireIdempotencyKey(key);
    return this.cashClosings.approve(this.ctx.requireTenantId(), id, dto, {
      user,
    });
  }

  @ApiOperation({ summary: 'Reject a submitted close (reason required)' })
  @Post('cash-closings/:id/reject')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(PERMISSION.TREASURY_ADJUST_APPROVE)
  rejectCashClose(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: DecideAdjustmentDto,
    @Headers('idempotency-key') key: string | undefined,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    requireIdempotencyKey(key);
    return this.cashClosings.reject(this.ctx.requireTenantId(), id, dto, {
      user,
    });
  }

  // ── cash register shifts ──────────────────────────────────────────────── //

  @ApiOperation({
    summary:
      'The open cash register shift and the cash boxes they may open one on (drives the shift-start prompt)',
  })
  @Get('cash-shifts/current')
  @RequireAnyPermission(
    PERMISSION.CASH_SHIFT_OPERATE,
    PERMISSION.CASH_SHIFT_READ,
  )
  currentCashShift(@CurrentUser() user: AuthenticatedUser) {
    return this.cashShifts.current(this.ctx.requireTenantId(), user);
  }

  @ApiOperation({
    summary:
      'Cash register shifts in scope (an operator without cash_shift.read sees only their own)',
  })
  @Get('cash-shifts')
  @RequireAnyPermission(
    PERMISSION.CASH_SHIFT_OPERATE,
    PERMISSION.CASH_SHIFT_READ,
  )
  listCashShifts(
    @Query() dto: QueryCashShiftsDto,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.cashShifts.list(this.ctx.requireTenantId(), user, dto);
  }

  @ApiOperation({
    summary: 'A cash register shift with its cash movements and history',
  })
  @Get('cash-shifts/:id')
  @RequireAnyPermission(
    PERMISSION.CASH_SHIFT_OPERATE,
    PERMISSION.CASH_SHIFT_READ,
  )
  getCashShift(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.cashShifts.detail(this.ctx.requireTenantId(), user, id);
  }

  @ApiOperation({
    summary:
      'Open a cash register shift on a branch cash box with the counted opening balance',
  })
  @Post('cash-shifts')
  @RequirePermissions(PERMISSION.CASH_SHIFT_OPERATE)
  openCashShift(
    @Body() dto: OpenCashShiftDto,
    @Headers('idempotency-key') key: string | undefined,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.cashShifts.open(this.ctx.requireTenantId(), dto, {
      key: requireIdempotencyKey(key),
      user,
    });
  }

  @ApiOperation({
    summary:
      'Close a cash register shift with the counted cash (expected amount and difference are server-computed)',
  })
  @Post('cash-shifts/:id/close')
  @HttpCode(HttpStatus.OK)
  @RequireAnyPermission(
    PERMISSION.CASH_SHIFT_OPERATE,
    PERMISSION.CASH_SHIFT_MANAGE,
  )
  closeCashShift(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: CloseCashShiftDto,
    @Headers('idempotency-key') key: string | undefined,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.cashShifts.close(this.ctx.requireTenantId(), id, dto, {
      key: requireIdempotencyKey(key),
      user,
    });
  }

  @ApiOperation({
    summary:
      'Record the reasons of a shift variance again after they were rejected (the earlier ones are kept)',
  })
  @Post('cash-shifts/:id/variance-reasons')
  @HttpCode(HttpStatus.OK)
  @RequireAnyPermission(
    PERMISSION.CASH_SHIFT_OPERATE,
    PERMISSION.CASH_SHIFT_MANAGE,
  )
  recordCashShiftVariance(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: RecordCashShiftVarianceDto,
    @Headers('idempotency-key') key: string | undefined,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    requireIdempotencyKey(key);
    return this.cashShifts.recordVariance(
      this.ctx.requireTenantId(),
      id,
      dto,
      user,
    );
  }

  @ApiOperation({
    summary:
      'Approve the recorded reasons of a shift variance (posts nothing: the daily cash close posts a difference)',
  })
  @Post('cash-shifts/:id/variance/approve')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(PERMISSION.TREASURY_ADJUST_APPROVE)
  approveCashShiftVariance(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: DecideAdjustmentDto,
    @Headers('idempotency-key') key: string | undefined,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    requireIdempotencyKey(key);
    return this.cashShifts.decideVariance(
      this.ctx.requireTenantId(),
      id,
      'APPROVED',
      dto,
      user,
    );
  }

  @ApiOperation({
    summary:
      'Reject the recorded reasons of a shift variance (reason required)',
  })
  @Post('cash-shifts/:id/variance/reject')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(PERMISSION.TREASURY_ADJUST_APPROVE)
  rejectCashShiftVariance(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: DecideAdjustmentDto,
    @Headers('idempotency-key') key: string | undefined,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    requireIdempotencyKey(key);
    return this.cashShifts.decideVariance(
      this.ctx.requireTenantId(),
      id,
      'REJECTED',
      dto,
      user,
    );
  }

  // ── reconciliation ────────────────────────────────────────────────────── //

  @ApiOperation({ summary: 'Match a movement to a statement line' })
  @Post('movements/:id/match')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(PERMISSION.TREASURY_MANAGE)
  async match(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: MatchMovementDto,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    const tenantId = this.ctx.requireTenantId();
    return this.reconciliation.match(tenantId, id, dto, {
      actorId: user?.id ?? null,
      scope: await this.scope(tenantId),
    });
  }

  @ApiOperation({ summary: 'Unmatch a movement (the history is kept)' })
  @Post('movements/:id/unmatch')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(PERMISSION.TREASURY_MANAGE)
  async unmatch(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    const tenantId = this.ctx.requireTenantId();
    return this.reconciliation.unmatch(tenantId, id, {
      actorId: user?.id ?? null,
      scope: await this.scope(tenantId),
    });
  }

  @ApiOperation({ summary: 'Reconciliation view' })
  @Get('reconciliation')
  @RequirePermissions(PERMISSION.TREASURY_READ)
  async reconciliationView(@Query() dto: QueryReconciliationDto) {
    const tenantId = this.ctx.requireTenantId();
    return this.reconciliation.view(tenantId, dto, await this.scope(tenantId));
  }
}
