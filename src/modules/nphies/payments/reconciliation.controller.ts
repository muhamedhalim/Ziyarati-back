import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';

import { ErrorCode } from '../../../common/errors';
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
import { NPHIES_REASON, nphiesError } from '../nphies.errors';
import { ClaimSettlementService } from './claim-settlement.service';
import { PaymentNoticeService } from './payment-notice.service';
import {
  ConfirmReceiptDto,
  ListReconciliationsQueryDto,
  ResolveMismatchDto,
} from './dto/reconciliation.dto';
import { ReconciliationService } from './reconciliation.service';

/**
 * Payer payment advice (spec 020, T159, T160, T162; R-22, R-31; XCV). Reads need `nphies.payments.read`; resolving a
 * mismatch and confirming the bank receipt need `nphies.payments.confirm` and are audited. NOTHING here moves money: no
 * route writes `payments`, `refunds`, Tap tables or treasury, and no route accepts an amount that the payer did not send
 * except the received bank amount the user types at confirmation. Displayed as PAYER SETTLEMENT, a separate measure.
 */
@ApiTags('NPHIES payment reconciliation')
@ApiBearerAuth('JWT-auth')
@Controller('nphies/payment-reconciliations')
@UseGuards(PermissionsGuard, ActiveTenantGuard)
@RequireActiveSubscription()
@RequireFeature(FeatureKey.NPHIES)
export class NphiesReconciliationController {
  constructor(
    private readonly reconciliations: ReconciliationService,
    private readonly settlement: ClaimSettlementService,
    private readonly notices: PaymentNoticeService,
    private readonly ctx: TenantContextService,
  ) {}

  @ApiOperation({ summary: 'List payer payment advices' })
  @Get()
  @RequirePermissions(PERMISSION.NPHIES_PAYMENTS_READ)
  async list(@Query() query: ListReconciliationsQueryDto) {
    return this.reconciliations.list(this.ctx.requireTenantId(), {
      status: query.status,
    });
  }

  @ApiOperation({
    summary:
      'Settlement inputs of one claim (payable, advised, confirmed, flags)',
  })
  @Get('claims/:claimId/settlement')
  @RequirePermissions(PERMISSION.NPHIES_PAYMENTS_READ)
  async claimSettlement(@Param('claimId', ParseUUIDPipe) claimId: string) {
    const view = await this.settlement.describe(
      this.ctx.requireTenantId(),
      claimId,
    );
    if (!view) {
      throw nphiesError(
        ErrorCode.NOT_FOUND,
        NPHIES_REASON.CLAIM_NOT_FOUND,
        'Claim not found.',
      );
    }
    return view;
  }

  @ApiOperation({
    summary: 'One payer payment advice with its allocations and checks',
  })
  @Get(':id')
  @RequirePermissions(PERMISSION.NPHIES_PAYMENTS_READ)
  async get(@Param('id', ParseUUIDPipe) id: string) {
    return this.reconciliations.get(this.ctx.requireTenantId(), id);
  }

  @ApiOperation({
    summary: 'Record the resolution of a mismatch',
    description:
      '**Requires `nphies.payments.confirm`.** `ACCEPTED_WITH_REASON` -> ALLOCATED, `HELD_FOR_PAYER` stays MISMATCH, `DUPLICATE_IGNORED` (a duplicate advice only) closes it. Audited. No amount is corrected and no money moves.',
  })
  @Post(':id/resolve-mismatch')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(PERMISSION.NPHIES_PAYMENTS_CONFIRM)
  async resolveMismatch(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: ResolveMismatchDto,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.reconciliations.resolveMismatch(
      this.ctx.requireTenantId(),
      user.id,
      id,
      dto,
    );
  }

  @ApiOperation({
    summary: 'Confirm the bank receipt',
    description:
      '**Requires `nphies.payments.confirm`.** ALLOCATED -> RECEIPT_CONFIRMED (the received amount equals the payment amount) or RECEIPT_CONFIRMED_WITH_DIFFERENCE (a reason is required). 409 NPHIES_RECONCILIATION_MISMATCH_UNRESOLVED while the record is MISMATCH. The PaymentNotice is queued after an exact confirmation only. No money movement.',
  })
  @Post(':id/confirm-receipt')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(PERMISSION.NPHIES_PAYMENTS_CONFIRM)
  async confirmReceipt(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: ConfirmReceiptDto,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    const tenantId = this.ctx.requireTenantId();
    const view = await this.reconciliations.confirmReceipt(
      tenantId,
      user.id,
      id,
      dto,
    );
    if (view.status === 'RECEIPT_CONFIRMED') {
      await this.notices.send(tenantId, user.id, id);
      return this.reconciliations.get(tenantId, id);
    }
    return view;
  }
}
