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
  UseGuards,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiConflictResponse,
  ApiHeader,
  ApiNotFoundResponse,
  ApiOkResponse,
  ApiOperation,
  ApiTags,
  ApiUnprocessableEntityResponse,
} from '@nestjs/swagger';

import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { RequirePermissions } from '../auth/decorators/permissions.decorator';
import { PermissionsGuard } from '../auth/guards/permissions.guard';
import type { AuthenticatedUser } from '../auth/interfaces/authenticated-user.interface';
import { RequireActiveSubscription } from '../subscription-billing/decorators/require-active-subscription.decorator';
import { RequireFeature } from '../subscription-billing/decorators/require-feature.decorator';
import { FeatureKey } from '../subscription-billing/feature-registry';
import { PERMISSION } from '../../rbac/rbac.constants';
import { TenantContextService } from '../../core/tenant-context/tenant-context.service';
import { ActiveTenantGuard } from '../../core/tenant-context/active-tenant.guard';
import { AppError, ErrorCode } from '../../common/errors';
import { parseIdempotencyKey } from '../../common/http/idempotency-key';
import {
  RecordInvoicePaymentDto,
  VisitCheckoutDto,
  type SplitPaymentLineDto,
} from './dto/visit-checkout.dto';
import {
  VisitCheckoutService,
  type CheckoutPaymentInput,
  type SplitLineInput,
} from './visit-checkout.service';

/** A write that takes money MUST be retry-safe: the client names the attempt. */
function requireIdempotencyKey(raw: string | undefined): string {
  const key = parseIdempotencyKey(raw);
  if (!key) {
    throw new AppError(ErrorCode.BAD_REQUEST, {
      message: 'The Idempotency-Key header is required',
    });
  }
  return key;
}

function toPaymentInput(dto: {
  method: CheckoutPaymentInput['method'];
  amount: string;
  cardType?: CheckoutPaymentInput['cardType'];
  amountReceived?: string;
  treasuryAccountId?: string;
  branchId?: string;
}): CheckoutPaymentInput {
  return {
    method: dto.method,
    amount: Number(dto.amount),
    cardType: dto.cardType,
    amountReceived:
      dto.amountReceived === undefined ? undefined : Number(dto.amountReceived),
    treasuryAccountId: dto.treasuryAccountId,
    branchId: dto.branchId,
  };
}

function toSplitLines(lines: SplitPaymentLineDto[]): SplitLineInput[] {
  return lines.map((l) => ({
    method: l.method,
    amount: Number(l.amount),
    cardType: l.cardType,
    amountReceived:
      l.amountReceived === undefined ? undefined : Number(l.amountReceived),
    treasuryAccountId: l.treasuryAccountId,
    branchId: l.branchId,
  }));
}

/**
 * Visit checkout — the ONE backend process behind "End session" on the
 * appointments page AND the queue board, and behind recording a further
 * (partial) payment on an invoice from the patient page or the invoices tab.
 * See {@link VisitCheckoutService}.
 *
 * Every route needs `appointments.payment.collect` (owner, receptionist).
 * Tenant, branch scope and ownership are decided server-side from the
 * authenticated principal — never from the request.
 */
@ApiTags('Visit checkout')
@ApiBearerAuth('JWT-auth')
@RequireFeature(FeatureKey.APPOINTMENTS)
@Controller()
@UseGuards(PermissionsGuard, ActiveTenantGuard)
@RequireActiveSubscription()
export class VisitCheckoutController {
  constructor(
    private readonly checkout: VisitCheckoutService,
    private readonly ctx: TenantContextService,
  ) {}

  @ApiOperation({
    summary: 'Preview the invoice of a visit (End-session modal)',
    description:
      '**Requires `appointments.payment.collect`.** The invoice as the backend computes it — clinic, branch, patient, doctor, lines, discount, total, what is already paid and the balance. Nothing is written.',
  })
  @ApiOkResponse({ description: 'The invoice preview.' })
  @ApiNotFoundResponse({
    description: 'Appointment not found in this clinic / branch scope.',
  })
  @ApiConflictResponse({
    description: 'The visit has no session to end (`context.reason`).',
  })
  @Get('appointments/:id/checkout')
  @RequirePermissions(PERMISSION.APPOINTMENTS_PAYMENT_COLLECT)
  preview(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.checkout.preview(this.ctx.requireTenantId(), user, id);
  }

  @ApiOperation({
    summary: 'End the session, issue the invoice and take a payment',
    description:
      '**Requires `appointments.payment.collect` (and `appointments.update` or `appointments.status.update` to end an open session).** One transaction: completes the visit (sale recorded, queue entry closed), issues the invoice once, records the payment — or, with `payments`, every line of a split payment, all or none. Idempotent per `Idempotency-Key`.',
  })
  @ApiHeader({ name: 'Idempotency-Key', required: true })
  @ApiOkResponse({ description: 'The final invoice, as stored.' })
  @ApiConflictResponse({
    description:
      'Not endable / insured / already paid / key reused (`context.reason`).',
  })
  @ApiUnprocessableEntityResponse({
    description: 'Payment required, or amount above the balance.',
  })
  @Post('appointments/:id/checkout')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(PERMISSION.APPOINTMENTS_PAYMENT_COLLECT)
  end(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: VisitCheckoutDto,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.checkout.checkout(this.ctx.requireTenantId(), user, id, {
      payment: dto.payment ? toPaymentInput(dto.payment) : undefined,
      payments: dto.payments ? toSplitLines(dto.payments) : undefined,
      idempotencyKey: requireIdempotencyKey(idempotencyKey),
    });
  }

  @ApiOperation({
    summary: 'Record a further (partial) or split payment against an invoice',
    description:
      '**Requires `appointments.payment.collect`.** Adds a payment to the SAME invoice (never a new one). The amount may not exceed the outstanding balance. With `payments`, records a split: several methods that together equal the outstanding balance, all or none. Idempotent per `Idempotency-Key`.',
  })
  @ApiHeader({ name: 'Idempotency-Key', required: true })
  @ApiOkResponse({ description: 'The payment and the updated invoice.' })
  @ApiNotFoundResponse({
    description: 'Invoice not found in this clinic / branch scope.',
  })
  @ApiConflictResponse({
    description: 'Insured / void / already paid / refunded / key reused.',
  })
  @ApiUnprocessableEntityResponse({
    description: 'Amount above the outstanding balance.',
  })
  @Post('invoices/:id/payments')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(PERMISSION.APPOINTMENTS_PAYMENT_COLLECT)
  pay(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: RecordInvoicePaymentDto,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    // A split replaces the single-payment fields: refuse a body that mixes them.
    const mixed =
      !!dto.payments &&
      [
        dto.method,
        dto.amount,
        dto.cardType,
        dto.amountReceived,
        dto.treasuryAccountId,
        dto.branchId,
      ].some((v) => v !== undefined);
    if (mixed) {
      throw new AppError(ErrorCode.UNPROCESSABLE_ENTITY, {
        message: 'Send one payment or a split payment, not both',
      });
    }
    return this.checkout.recordInvoicePayment(
      this.ctx.requireTenantId(),
      user,
      id,
      {
        ...(dto.payments
          ? { payments: toSplitLines(dto.payments) }
          : { payment: toPaymentInput(dto) }),
        idempotencyKey: requireIdempotencyKey(idempotencyKey),
      },
    );
  }
}
