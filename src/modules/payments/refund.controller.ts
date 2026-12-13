import {
  Body,
  Controller,
  Get,
  Headers,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiCreatedResponse,
  ApiForbiddenResponse,
  ApiNotFoundResponse,
  ApiOkResponse,
  ApiOperation,
  ApiParam,
  ApiTags,
  ApiUnauthorizedResponse,
  ApiUnprocessableEntityResponse,
} from '@nestjs/swagger';

import { RefundService } from './refund.service';
import { CreateRefundDto } from './dto/create-refund.dto';
import { QueryRefundsDto } from './dto/query-refunds.dto';
import {
  CreateInvoiceRefundDto,
  InvoiceRefundContextDto,
  InvoiceRefundQuoteDto,
} from './dto/invoice-refund.dto';
import { InvoiceRefundService } from './invoice-refund.service';
import { RefundPayoutAccountsService } from './refund-payout-accounts.service';
import { requireIdempotencyKey } from '../../common/http/idempotency-key';

import { RequirePermissions } from '../auth/decorators/permissions.decorator';
import { PermissionsGuard } from '../auth/guards/permissions.guard';
import { PERMISSION } from '../../rbac/rbac.constants';
import { TenantContextService } from '../../core/tenant-context/tenant-context.service';
import { BranchScopeService } from '../../core/branch-scope/branch-scope.service';
import { ActiveTenantGuard } from '../../core/tenant-context/active-tenant.guard';
import { RequireActiveSubscription } from '../subscription-billing/decorators/require-active-subscription.decorator';
import { RequireFeature } from '../subscription-billing/decorators/require-feature.decorator';
import { FeatureKey } from '../subscription-billing/feature-registry';

const S_ERROR = {
  type: 'object',
  properties: {
    statusCode: { type: 'number' },
    errorCode: { type: 'string' },
    message: { type: 'string' },
    requestId: { type: 'string', format: 'uuid' },
    timestamp: { type: 'string', format: 'date-time' },
  },
};

/**
 * Refunds. Guarded by PermissionsGuard + ActiveTenantGuard; tenant id from
 * TenantContext. Creating a refund requires `refunds.manage`.
 */
@ApiTags('Refunds')
@ApiBearerAuth('JWT-auth')
@RequireFeature(FeatureKey.PAYMENTS)
@Controller('refunds')
@UseGuards(PermissionsGuard, ActiveTenantGuard)
@RequireActiveSubscription()
export class RefundController {
  constructor(
    private readonly refunds: RefundService,
    private readonly ctx: TenantContextService,
    private readonly branchScope: BranchScopeService,
    private readonly invoiceRefunds: InvoiceRefundService,
    private readonly payouts: RefundPayoutAccountsService,
  ) {}

  @ApiOperation({
    summary: 'Refund screen data for the invoice of a payment',
    description:
      '**Protected — `refunds.manage`. Clinic active.** The invoice, each line with what was already refunded and what is still refundable, the money still held, and earlier refunds. `available: false` means the payment has no invoice with service lines (refund by amount instead).',
  })
  @ApiOkResponse({ description: 'Refund context.' })
  @ApiNotFoundResponse({
    description: 'Payment not found in this tenant or branch scope.',
    schema: S_ERROR,
  })
  // Both GET routes are declared before `:id`, which would otherwise capture them.
  @Get('invoice-context')
  @RequirePermissions(PERMISSION.REFUNDS_MANAGE)
  async invoiceContext(@Query() query: InvoiceRefundContextDto) {
    const tenantId = this.ctx.requireTenantId();
    return this.invoiceRefunds.context(
      tenantId,
      query.paymentId,
      await this.branchScope.resolveCurrent(tenantId),
    );
  }

  @ApiOperation({
    summary: 'Quote a refund of selected invoice lines',
    description:
      '**Protected — `refunds.manage`. Clinic active.** The amount the server would refund for these lines and which payments it would come from. Writes nothing.',
  })
  @ApiOkResponse({ description: 'Refund quote.' })
  @ApiUnprocessableEntityResponse({
    description: 'No invoice, or a line that is not on it.',
    schema: S_ERROR,
  })
  @Get('invoice-quote')
  @RequirePermissions(PERMISSION.REFUNDS_MANAGE)
  async invoiceQuote(@Query() query: InvoiceRefundQuoteDto) {
    const tenantId = this.ctx.requireTenantId();
    return this.invoiceRefunds.quote(
      tenantId,
      query.paymentId,
      query.itemIds,
      await this.branchScope.resolveCurrent(tenantId),
    );
  }

  @ApiOperation({
    summary: 'Accounts a counter refund of this payment can be paid from',
    description:
      '**Protected — `refunds.manage`. Clinic active.** Open bank accounts and cash boxes in the payment currency that the caller may use. Names only — no balances or bank details.',
  })
  @ApiOkResponse({ description: 'Selectable accounts.' })
  @ApiNotFoundResponse({
    description: 'Payment not found in this tenant or branch scope.',
    schema: S_ERROR,
  })
  @Get('payout-accounts')
  @RequirePermissions(PERMISSION.REFUNDS_MANAGE)
  async payoutAccounts(@Query() query: InvoiceRefundContextDto) {
    const tenantId = this.ctx.requireTenantId();
    return this.payouts.list(
      tenantId,
      query.paymentId,
      await this.branchScope.resolveCurrent(tenantId),
    );
  }

  @ApiOperation({
    summary: 'Refund selected lines of an invoice',
    description:
      '**Protected — `refunds.manage`. Clinic active.** Requires an `Idempotency-Key` header. The amount is computed by the server from the stored invoice, payments and refunds; one refund is recorded per payment that returns money, linked to the invoice and its lines. The invoice content is not changed.',
  })
  @ApiCreatedResponse({ description: 'Refund recorded.' })
  @ApiUnprocessableEntityResponse({
    description: 'No invoice, a line not on it, or a gateway decline.',
    schema: S_ERROR,
  })
  @Post('invoice')
  @RequirePermissions(PERMISSION.REFUNDS_MANAGE)
  async createInvoiceRefund(
    @Body() dto: CreateInvoiceRefundDto,
    @Headers('idempotency-key') rawKey: string | undefined,
  ) {
    const tenantId = this.ctx.requireTenantId();
    return this.invoiceRefunds.create(tenantId, dto, {
      idempotencyKey: requireIdempotencyKey(rawKey),
      userId: this.ctx.getUser()?.id,
      scope: await this.branchScope.resolveCurrent(tenantId),
    });
  }

  @ApiOperation({
    summary: 'Create a refund (full or partial)',
    description:
      '**Protected — `refunds.manage`. Clinic active.** Refunds a paid payment through the gateway abstraction. Omit `amount` for a full refund of the remaining balance; partial refunds advance the payment to PARTIALLY_REFUNDED. A gateway decline returns 422 and persists nothing.',
  })
  @ApiCreatedResponse({ description: 'Refund created.' })
  @ApiUnauthorizedResponse({
    description: 'Missing or invalid access token.',
    schema: S_ERROR,
  })
  @ApiForbiddenResponse({
    description: 'Caller lacks `refunds.manage`, or clinic inactive.',
    schema: S_ERROR,
  })
  @ApiNotFoundResponse({
    description: 'Payment not found in this tenant.',
    schema: S_ERROR,
  })
  @ApiUnprocessableEntityResponse({
    description:
      'Payment not refundable, amount exceeds remaining, or gateway declined.',
    schema: S_ERROR,
  })
  @Post()
  @RequirePermissions(PERMISSION.REFUNDS_MANAGE)
  async create(@Body() dto: CreateRefundDto) {
    const tenantId = this.ctx.requireTenantId();
    return this.refunds.create(tenantId, dto, this.ctx.getUser()?.id, {
      scope: await this.branchScope.resolveCurrent(tenantId),
    });
  }

  @ApiOperation({
    summary: 'List refunds',
    description:
      '**Protected — `payments.read`. Clinic active.** Tenant-scoped, newest first, with optional payment/status filters.',
  })
  @ApiOkResponse({ description: 'Paginated refunds.' })
  @ApiUnauthorizedResponse({
    description: 'Missing or invalid access token.',
    schema: S_ERROR,
  })
  @ApiForbiddenResponse({
    description: 'Caller lacks `payments.read`, or clinic inactive.',
    schema: S_ERROR,
  })
  @Get()
  @RequirePermissions(PERMISSION.PAYMENTS_READ)
  async list(@Query() query: QueryRefundsDto) {
    const tenantId = this.ctx.requireTenantId();
    return this.refunds.list(
      tenantId,
      query,
      await this.branchScope.resolveCurrent(tenantId),
    );
  }

  @ApiOperation({
    summary: 'Get refund details',
    description:
      '**Protected — `payments.read`. Clinic active.** A refund from another tenant returns 404.',
  })
  @ApiParam({
    name: 'id',
    description: 'Refund UUID',
    type: 'string',
    format: 'uuid',
  })
  @ApiOkResponse({ description: 'Refund details.' })
  @ApiUnauthorizedResponse({
    description: 'Missing or invalid access token.',
    schema: S_ERROR,
  })
  @ApiForbiddenResponse({
    description: 'Caller lacks `payments.read`, or clinic inactive.',
    schema: S_ERROR,
  })
  @ApiNotFoundResponse({
    description: 'Refund not found in this tenant.',
    schema: S_ERROR,
  })
  @Get(':id')
  @RequirePermissions(PERMISSION.PAYMENTS_READ)
  async findOne(@Param('id', ParseUUIDPipe) id: string) {
    const tenantId = this.ctx.requireTenantId();
    return this.refunds.findOneForClient(
      tenantId,
      id,
      await this.branchScope.resolveCurrent(tenantId),
    );
  }
}
