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
  Res,
  UseGuards,
} from '@nestjs/common';
import type { Response } from 'express';
import {
  ApiBearerAuth,
  ApiCreatedResponse,
  ApiConflictResponse,
  ApiForbiddenResponse,
  ApiNotFoundResponse,
  ApiOkResponse,
  ApiOperation,
  ApiParam,
  ApiTags,
  ApiUnauthorizedResponse,
  ApiUnprocessableEntityResponse,
} from '@nestjs/swagger';

import { InvoiceService } from './invoice.service';
import { CreditNoteDocumentService } from './credit-note-document.service';
import {
  InvoiceAuditService,
  INVOICE_AUDIT_ACTION,
} from './invoice-audit.service';
import { CreateInvoiceDto } from './dto/create-invoice.dto';
import { AddInvoiceItemsDto } from './dto/add-invoice-item.dto';
import { QueryInvoicesDto } from './dto/query-invoices.dto';
import { QueryUninvoicedVisitsDto } from './dto/query-uninvoiced-visits.dto';
import { VoidInvoiceDto } from './dto/void-invoice.dto';
import { StorageService } from '../storage/storage.service';
import { AppError, ErrorCode } from '../../common/errors';
import { requireIdempotencyKey } from '../../common/http/idempotency-key';

import { CurrentUser } from '../auth/decorators/current-user.decorator';
import type { AuthenticatedUser } from '../auth/interfaces/authenticated-user.interface';
import { RequirePermissions } from '../auth/decorators/permissions.decorator';
import { RequireAnyPermission } from '../auth/decorators/require-any-permission.decorator';
import { BranchScopeService } from '../../core/branch-scope/branch-scope.service';
import { PermissionsGuard } from '../auth/guards/permissions.guard';
import { PERMISSION } from '../../rbac/rbac.constants';
import { TenantContextService } from '../../core/tenant-context/tenant-context.service';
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
 * Invoices (clinic → customer). Guarded by PermissionsGuard + ActiveTenantGuard;
 * tenant id from TenantContext. Numbers are tenant-scoped; totals auto-calculated.
 */
@ApiTags('Invoices')
@ApiBearerAuth('JWT-auth')
@RequireFeature(FeatureKey.PAYMENTS)
@Controller('invoices')
@UseGuards(PermissionsGuard, ActiveTenantGuard)
@RequireActiveSubscription()
export class InvoiceController {
  constructor(
    private readonly invoices: InvoiceService,
    private readonly creditNotes: CreditNoteDocumentService,
    private readonly ctx: TenantContextService,
    private readonly storage: StorageService,
    private readonly audit: InvoiceAuditService,
    private readonly branchScope: BranchScopeService,
  ) {}

  @ApiOperation({
    summary: 'Create an invoice (DRAFT)',
    description:
      '**Protected — `invoices.manage`. Clinic active.** Creates a DRAFT invoice with a tenant-scoped number. Optional initial line items are accepted; the total is auto-calculated.',
  })
  @ApiCreatedResponse({ description: 'Invoice created (with items).' })
  @ApiUnauthorizedResponse({
    description: 'Missing or invalid access token.',
    schema: S_ERROR,
  })
  @ApiForbiddenResponse({
    description: 'Caller lacks `invoices.manage`, or clinic inactive.',
    schema: S_ERROR,
  })
  @Post()
  @RequirePermissions(PERMISSION.INVOICES_MANAGE)
  create(@Body() dto: CreateInvoiceDto) {
    return this.invoices.create(this.ctx.requireTenantId(), dto);
  }

  @ApiOperation({
    summary: 'Add line items to a DRAFT invoice',
    description:
      '**Protected — `invoices.manage`. Clinic active.** Appends items and recomputes the total. Only DRAFT invoices can be modified (422 otherwise).',
  })
  @ApiParam({
    name: 'id',
    description: 'Invoice UUID',
    type: 'string',
    format: 'uuid',
  })
  @ApiOkResponse({ description: 'Items added; invoice with new total.' })
  @ApiUnauthorizedResponse({
    description: 'Missing or invalid access token.',
    schema: S_ERROR,
  })
  @ApiForbiddenResponse({
    description: 'Caller lacks `invoices.manage`, or clinic inactive.',
    schema: S_ERROR,
  })
  @ApiNotFoundResponse({
    description: 'Invoice not found in this tenant.',
    schema: S_ERROR,
  })
  @ApiUnprocessableEntityResponse({
    description: 'Invoice is not DRAFT.',
    schema: S_ERROR,
  })
  @Post(':id/items')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(PERMISSION.INVOICES_MANAGE)
  addItems(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: AddInvoiceItemsDto,
  ) {
    return this.invoices.addItems(this.ctx.requireTenantId(), id, dto);
  }

  @ApiOperation({
    summary: 'Finalize an invoice (DRAFT → OPEN)',
    description:
      '**Protected — `invoices.manage`. Clinic active.** Issues the invoice (stamps `issued_at`). 409 if it is no longer DRAFT.',
  })
  @ApiParam({
    name: 'id',
    description: 'Invoice UUID',
    type: 'string',
    format: 'uuid',
  })
  @ApiOkResponse({ description: 'Invoice finalized (OPEN).' })
  @ApiUnauthorizedResponse({
    description: 'Missing or invalid access token.',
    schema: S_ERROR,
  })
  @ApiForbiddenResponse({
    description: 'Caller lacks `invoices.manage`, or clinic inactive.',
    schema: S_ERROR,
  })
  @ApiNotFoundResponse({
    description: 'Invoice not found in this tenant.',
    schema: S_ERROR,
  })
  @ApiConflictResponse({
    description: 'Invoice already finalized.',
    schema: S_ERROR,
  })
  @Post(':id/finalize')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(PERMISSION.INVOICES_MANAGE)
  finalize(@Param('id', ParseUUIDPipe) id: string) {
    return this.invoices.finalize(this.ctx.requireTenantId(), id);
  }

  @ApiOperation({
    summary: 'List invoices',
    description:
      '**Protected — `invoices.read`. Clinic active.** Tenant-scoped, newest first, with status/customer/date filters and pagination.',
  })
  @ApiOkResponse({ description: 'Paginated invoices.' })
  @ApiUnauthorizedResponse({
    description: 'Missing or invalid access token.',
    schema: S_ERROR,
  })
  @ApiForbiddenResponse({
    description: 'Caller lacks `invoices.read`, or clinic inactive.',
    schema: S_ERROR,
  })
  @Get()
  @RequirePermissions(PERMISSION.INVOICES_READ)
  async list(@Query() query: QueryInvoicesDto) {
    const tenantId = this.ctx.requireTenantId();
    return this.invoices.list(
      tenantId,
      query,
      await this.branchScope.resolveCurrent(tenantId),
    );
  }

  @ApiOperation({
    summary: 'Completed visits that have no invoice yet',
    description:
      '**Protected — `invoices.read`. Clinic active.** Completed, priced, non-insured visits with no live invoice ("Completed, not invoiced"), newest completion first. Branch-scoped: a branch-restricted caller sees only their own branches’ visits.',
  })
  @ApiOkResponse({ description: 'Paginated uninvoiced visits.' })
  @ApiUnauthorizedResponse({
    description: 'Missing or invalid access token.',
    schema: S_ERROR,
  })
  @ApiForbiddenResponse({
    description: 'Caller lacks `invoices.read`, or clinic inactive.',
    schema: S_ERROR,
  })
  // Declared before `:id` so the literal segment is never read as an invoice id.
  @Get('uninvoiced-visits')
  @RequirePermissions(PERMISSION.INVOICES_READ)
  async uninvoicedVisits(@Query() query: QueryUninvoicedVisitsDto) {
    const tenantId = this.ctx.requireTenantId();
    return this.invoices.uninvoicedVisits(
      tenantId,
      await this.branchScope.resolveCurrent(tenantId),
      query,
    );
  }

  @ApiOperation({
    summary: 'A patient’s invoices, payments and balance',
    description:
      '**Protected — `invoices.read` or `appointments.payment.collect`. Clinic active.** Invoiced / paid / outstanding totals per currency, plus the patient’s invoice and payment history (method, date, who collected). Tenant and branch scoped; another tenant’s customer returns 404.',
  })
  @ApiParam({ name: 'customerId', type: 'string', format: 'uuid' })
  @ApiOkResponse({ description: 'The patient’s financial summary.' })
  @ApiNotFoundResponse({
    description: 'Customer not found in this tenant.',
    schema: S_ERROR,
  })
  @Get('customer/:customerId/summary')
  @RequireAnyPermission(
    PERMISSION.INVOICES_READ,
    PERMISSION.APPOINTMENTS_PAYMENT_COLLECT,
  )
  async customerSummary(
    @Param('customerId', ParseUUIDPipe) customerId: string,
  ) {
    const tenantId = this.ctx.requireTenantId();
    return this.invoices.customerFinancials(
      tenantId,
      customerId,
      await this.branchScope.resolveCurrent(tenantId),
    );
  }

  @ApiOperation({
    summary: 'Get an invoice with its totals, balance and payment history',
    description:
      '**Protected — `invoices.read` or `appointments.payment.collect`. Clinic active.** The invoice exactly as stored: lines, discount, total, paid, balance due and every payment (method, amount, date, who collected). Another tenant’s (or branch’s) invoice returns 404.',
  })
  @ApiParam({ name: 'id', type: 'string', format: 'uuid' })
  @ApiOkResponse({ description: 'The invoice view.' })
  @ApiNotFoundResponse({
    description: 'Invoice not found in this tenant / branch scope.',
    schema: S_ERROR,
  })
  @Get(':id/detail')
  @RequireAnyPermission(
    PERMISSION.INVOICES_READ,
    PERMISSION.APPOINTMENTS_PAYMENT_COLLECT,
  )
  async detail(@Param('id', ParseUUIDPipe) id: string) {
    const tenantId = this.ctx.requireTenantId();
    return this.invoices.getView(
      tenantId,
      id,
      await this.branchScope.resolveCurrent(tenantId),
    );
  }

  @ApiOperation({
    summary: 'Get invoice details (with items)',
    description:
      "**Protected — `invoices.read`. Clinic active.** Returns the invoice and its line items. Another tenant's invoice returns 404.",
  })
  @ApiParam({
    name: 'id',
    description: 'Invoice UUID',
    type: 'string',
    format: 'uuid',
  })
  @ApiOkResponse({ description: 'Invoice with items.' })
  @ApiUnauthorizedResponse({
    description: 'Missing or invalid access token.',
    schema: S_ERROR,
  })
  @ApiForbiddenResponse({
    description: 'Caller lacks `invoices.read`, or clinic inactive.',
    schema: S_ERROR,
  })
  @ApiNotFoundResponse({
    description: 'Invoice not found in this tenant.',
    schema: S_ERROR,
  })
  @Get(':id')
  @RequirePermissions(PERMISSION.INVOICES_READ)
  async getOne(@Param('id', ParseUUIDPipe) id: string) {
    const tenantId = this.ctx.requireTenantId();
    return this.invoices.getOne(
      tenantId,
      id,
      await this.branchScope.resolveCurrent(tenantId),
    );
  }

  @ApiOperation({
    summary: 'Void an unpaid invoice',
    description:
      '**Protected — `invoices.manage`. Clinic active. Requires an `Idempotency-Key` header.** Voids an issued invoice that has no captured payment (OD-3): sets the void date, reason and actor, takes its balance out of the receivables and writes an audit transition. The same key replays the original result; the same key with another reason is 409 `KEY_REUSED`. 409 `INVALID_STATE` when the invoice is already void, a draft, or has a payment on it; 409 `PERIOD_CLOSED` when today’s financial month is closed.',
  })
  @ApiParam({ name: 'id', type: 'string', format: 'uuid' })
  @ApiOkResponse({ description: 'The voided invoice view.' })
  @ApiNotFoundResponse({
    description: 'Invoice not found in this tenant / branch scope.',
    schema: S_ERROR,
  })
  @ApiConflictResponse({
    description:
      'Invalid state, key reused for a different request, or closed period.',
    schema: S_ERROR,
  })
  @Post(':id/void')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(PERMISSION.INVOICES_MANAGE)
  async voidInvoice(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: VoidInvoiceDto,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    const tenantId = this.ctx.requireTenantId();
    const { invoice } = await this.invoices.voidInvoice(tenantId, id, {
      reason: dto.reason,
      idempotencyKey: requireIdempotencyKey(idempotencyKey),
      actorUserId: user?.id ?? null,
      scope: await this.branchScope.resolveCurrent(tenantId),
    });
    return invoice;
  }

  @ApiOperation({
    summary: 'Get the invoice document (PDF)',
    description:
      '**Protected — `invoices.read`. Clinic active.** T096 (FR-I001, FR-I007, FR-I009, FR-I012). ' +
      '200 with a short-lived signed URL once rendered; 202 while a render is pending, with ' +
      '`zatca {status, reason}` while the invoice still waits for its ZATCA QR code; 409 for a ' +
      "DRAFT invoice — nothing to download yet. Another tenant's invoice is a 404, indistinguishable " +
      'from one that does not exist (FR-I008). Recorded to the audit trail (FR-I014).',
  })
  @ApiParam({
    name: 'id',
    description: 'Invoice UUID',
    type: 'string',
    format: 'uuid',
  })
  @ApiOkResponse({
    description: 'Signed download URL for the rendered document.',
  })
  @ApiUnauthorizedResponse({
    description: 'Missing or invalid access token.',
    schema: S_ERROR,
  })
  @ApiForbiddenResponse({
    description: 'Caller lacks `invoices.read`, or clinic inactive.',
    schema: S_ERROR,
  })
  @ApiNotFoundResponse({
    description: 'Invoice not found in this tenant.',
    schema: S_ERROR,
  })
  @ApiConflictResponse({
    description: 'Invoice is DRAFT — no document to download.',
    schema: S_ERROR,
  })
  @Get(':id/document')
  @RequirePermissions(PERMISSION.INVOICES_READ)
  async getDocument(
    @Param('id', ParseUUIDPipe) id: string,
    @Res({ passthrough: true }) res: Response,
  ) {
    return this.download(id, res, 'a4');
  }

  @ApiOperation({
    summary: 'Get the invoice as an 80 mm receipt (PDF)',
    description:
      '**Protected — `invoices.read`. Clinic active.** The thermal-printer copy of the invoice, ' +
      'rendered when first asked for: 202 until it is ready, then 200 with a short-lived signed ' +
      'URL. The same rules as the A4 document, including no copy before the ZATCA QR code.',
  })
  @ApiParam({
    name: 'id',
    description: 'Invoice UUID',
    type: 'string',
    format: 'uuid',
  })
  @ApiNotFoundResponse({
    description: 'Invoice not found in this tenant.',
    schema: S_ERROR,
  })
  @ApiConflictResponse({
    description: 'Invoice is DRAFT — no document to download.',
    schema: S_ERROR,
  })
  @Get(':id/receipt')
  @RequirePermissions(PERMISSION.INVOICES_READ)
  async getReceipt(
    @Param('id', ParseUUIDPipe) id: string,
    @Res({ passthrough: true }) res: Response,
  ) {
    return this.download(id, res, 'receipt');
  }

  private async download(id: string, res: Response, format: 'a4' | 'receipt') {
    const tenantId = this.ctx.requireTenantId();
    const state = await this.invoices.getDocumentState(
      tenantId,
      id,
      await this.branchScope.resolveCurrent(tenantId),
      format,
    );

    if (state.state === 'draft') {
      throw new AppError(ErrorCode.CONFLICT, {
        message: 'A draft invoice has no document to download',
      });
    }
    if (state.state === 'pending') {
      res.status(HttpStatus.ACCEPTED);
      return {
        status: 'pending',
        ...(state.zatca ? { zatca: state.zatca } : {}),
      };
    }

    const url = await this.storage.getSignedDownloadUrl(
      state.documentKey,
      tenantId,
    );
    await this.audit.record(
      INVOICE_AUDIT_ACTION.DOCUMENT_DOWNLOADED,
      tenantId,
      id,
      this.ctx.getUser()?.id,
    );
    return { status: 'ready', url };
  }

  @ApiOperation({
    summary: 'The credit notes of an invoice',
    description:
      '**Protected — `invoices.read`.** E-invoicing credit notes raised by refunds and voids.',
  })
  @Get(':id/credit-notes')
  @RequirePermissions(PERMISSION.INVOICES_READ)
  async listCreditNotes(@Param('id', ParseUUIDPipe) id: string) {
    const tenantId = this.ctx.requireTenantId();
    // Another clinic's or branch's invoice is not found.
    await this.invoices.findOne(
      tenantId,
      id,
      await this.branchScope.resolveCurrent(tenantId),
    );
    return { items: await this.creditNotes.list(tenantId, id) };
  }

  @ApiOperation({
    summary: 'A credit note document',
    description:
      '**Protected — `invoices.read`.** 200 with a short-lived signed URL once rendered; 202 ' +
      'while a render is pending, with `zatca {status, reason}` while the note waits for its QR code.',
  })
  @Get(':id/credit-notes/:noteId/document')
  @RequirePermissions(PERMISSION.INVOICES_READ)
  async getCreditNoteDocument(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('noteId', ParseUUIDPipe) noteId: string,
    @Res({ passthrough: true }) res: Response,
  ) {
    const tenantId = this.ctx.requireTenantId();
    await this.invoices.findOne(
      tenantId,
      id,
      await this.branchScope.resolveCurrent(tenantId),
    );
    const state = await this.creditNotes.state(tenantId, id, noteId);
    if (state.state === 'pending') {
      res.status(HttpStatus.ACCEPTED);
      return {
        status: 'pending',
        ...(state.zatca ? { zatca: state.zatca } : {}),
      };
    }
    const url = await this.storage.getSignedDownloadUrl(
      state.documentKey,
      tenantId,
    );
    await this.audit.record(
      INVOICE_AUDIT_ACTION.DOCUMENT_DOWNLOADED,
      tenantId,
      id,
      this.ctx.getUser()?.id,
    );
    return { status: 'ready', url };
  }

  @ApiOperation({
    summary: 'Regenerate the invoice document',
    description:
      '**Protected — `invoices.manage`. Clinic active.** T096 (FR-I010) — forces a fresh render, ' +
      "e.g. after the invoice's payment state changed. 409 for a DRAFT invoice.",
  })
  @ApiParam({
    name: 'id',
    description: 'Invoice UUID',
    type: 'string',
    format: 'uuid',
  })
  @ApiOkResponse({ description: 'Regeneration triggered.' })
  @ApiUnauthorizedResponse({
    description: 'Missing or invalid access token.',
    schema: S_ERROR,
  })
  @ApiForbiddenResponse({
    description: 'Caller lacks `invoices.manage`, or clinic inactive.',
    schema: S_ERROR,
  })
  @ApiNotFoundResponse({
    description: 'Invoice not found in this tenant.',
    schema: S_ERROR,
  })
  @ApiConflictResponse({
    description: 'Invoice is DRAFT — nothing to regenerate.',
    schema: S_ERROR,
  })
  @Post(':id/document/regenerate')
  @HttpCode(HttpStatus.ACCEPTED)
  @RequirePermissions(PERMISSION.INVOICES_MANAGE)
  async regenerateDocument(@Param('id', ParseUUIDPipe) id: string) {
    await this.invoices.regenerateDocument(this.ctx.requireTenantId(), id);
    return { status: 'pending' };
  }
}
