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
  UploadedFile,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import {
  ApiBearerAuth,
  ApiConsumes,
  ApiOperation,
  ApiTags,
} from '@nestjs/swagger';

import { AppError, ErrorCode } from '../../common/errors';
import { requireIdempotencyKey } from '../../common/http/idempotency-key';
import { UploadRateLimit } from '../../common/throttler/upload-rate-limit.guard';
import { BranchScopeService } from '../../core/branch-scope/branch-scope.service';
import { ActiveTenantGuard } from '../../core/tenant-context/active-tenant.guard';
import { TenantContextService } from '../../core/tenant-context/tenant-context.service';
import { PERMISSION } from '../../rbac/rbac.constants';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { RequireAnyPermission } from '../auth/decorators/require-any-permission.decorator';
import { RequirePermissions } from '../auth/decorators/permissions.decorator';
import { PermissionsGuard } from '../auth/guards/permissions.guard';
import type { AuthenticatedUser } from '../auth/interfaces/authenticated-user.interface';
import {
  MAX_UPLOAD_BYTES,
  type MulterLimitsWithNestingDepth,
} from '../storage/storage.constants';
import { RequireActiveSubscription } from '../subscription-billing/decorators/require-active-subscription.decorator';
import { RequireFeature } from '../subscription-billing/decorators/require-feature.decorator';
import { FeatureKey } from '../subscription-billing/feature-registry';
import {
  CreateExpenseCategoryDto,
  CreateExpenseDto,
  CreateRecurringRuleDto,
  PayExpenseDto,
  QueryExpensesDto,
  RefundExpensePaymentDto,
  ReverseExpenseDto,
  UpdateExpenseCategoryDto,
  VoidExpenseDto,
} from './dto/expenses.dto';
import { ExpenseCategoriesService } from './expense-categories.service';
import { ExpensePaymentsService } from './expense-payments.service';
import { ExpenseQueryService } from './expense-query.service';
import { ExpensesService } from './expenses.service';
import { RecurringRulesService } from './recurring-rules.service';

const UPLOAD_LIMITS: MulterLimitsWithNestingDepth = {
  fileSize: MAX_UPLOAD_BYTES,
  fieldNestingDepth: 5,
  fields: 5,
};

interface UploadedFileLike {
  originalname: string;
  mimetype: string;
  size: number;
  buffer: Buffer;
}

/**
 * Expenses (spec 018, contracts/api.md §3). Tenant from context only; every
 * read and write is branch-scoped through the allocations (a foreign record is
 * a 404). Writes that change money or financial state require the
 * `Idempotency-Key` header. Static routes are declared before `:id`.
 */
@ApiTags('Expenses')
@ApiBearerAuth('JWT-auth')
@RequireFeature(FeatureKey.PAYMENTS)
@Controller('expenses')
@UseGuards(PermissionsGuard, ActiveTenantGuard)
@RequireActiveSubscription()
export class ExpensesController {
  constructor(
    private readonly ctx: TenantContextService,
    private readonly branchScope: BranchScopeService,
    private readonly expenses: ExpensesService,
    private readonly payments: ExpensePaymentsService,
    private readonly query: ExpenseQueryService,
    private readonly categories: ExpenseCategoriesService,
    private readonly rules: RecurringRulesService,
  ) {}

  private async scope(tenantId: string, user: AuthenticatedUser) {
    return this.branchScope.resolve(tenantId, user);
  }

  @ApiOperation({ summary: 'What the new-expense dialog needs: currency, and a limited creator limit and own branches' })
  @Get('context')
  @RequireAnyPermission(PERMISSION.EXPENSES_READ, PERMISSION.EXPENSES_CREATE)
  context(@CurrentUser() user: AuthenticatedUser) {
    return this.expenses.context(this.ctx.requireTenantId(), user);
  }

  // ── categories (static routes first) ──────────────────────────────────── //

  @ApiOperation({ summary: 'Expense categories (seeds the defaults lazily)' })
  @Get('categories')
  @RequireAnyPermission(PERMISSION.EXPENSES_READ, PERMISSION.EXPENSES_CREATE)
  listCategories() {
    return this.categories.list(this.ctx.requireTenantId());
  }

  @ApiOperation({ summary: 'Add a custom category' })
  @Post('categories')
  @RequirePermissions(PERMISSION.EXPENSES_CONFIGURE)
  createCategory(
    @Body() dto: CreateExpenseCategoryDto,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.categories.create(this.ctx.requireTenantId(), dto, user?.id ?? null);
  }

  @ApiOperation({ summary: 'Rename a custom category' })
  @Patch('categories/:id')
  @RequirePermissions(PERMISSION.EXPENSES_CONFIGURE)
  renameCategory(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateExpenseCategoryDto,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.categories.rename(this.ctx.requireTenantId(), id, dto, user?.id ?? null);
  }

  @ApiOperation({ summary: 'Archive a category (never deleted)' })
  @Post('categories/:id/archive')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(PERMISSION.EXPENSES_CONFIGURE)
  archiveCategory(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.categories.archive(this.ctx.requireTenantId(), id, user?.id ?? null);
  }

  // ── recurring rules ───────────────────────────────────────────────────── //

  @ApiOperation({ summary: 'Recurring expense rules' })
  @Get('recurring-rules')
  @RequirePermissions(PERMISSION.EXPENSES_READ)
  async listRules(@CurrentUser() user: AuthenticatedUser) {
    const tenantId = this.ctx.requireTenantId();
    return this.rules.list(tenantId, await this.scope(tenantId, user));
  }

  @ApiOperation({ summary: 'Create a recurring expense rule' })
  @Post('recurring-rules')
  @RequirePermissions(PERMISSION.EXPENSES_CONFIGURE)
  createRule(
    @Body() dto: CreateRecurringRuleDto,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.rules.create(this.ctx.requireTenantId(), dto, user?.id ?? null);
  }

  @ApiOperation({ summary: 'Pause a recurring rule' })
  @Post('recurring-rules/:id/pause')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(PERMISSION.EXPENSES_CONFIGURE)
  pauseRule(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.rules.pause(this.ctx.requireTenantId(), id, user?.id ?? null);
  }

  @ApiOperation({ summary: 'Resume a paused recurring rule' })
  @Post('recurring-rules/:id/resume')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(PERMISSION.EXPENSES_CONFIGURE)
  resumeRule(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.rules.resume(this.ctx.requireTenantId(), id, user?.id ?? null);
  }

  @ApiOperation({ summary: 'End a recurring rule (final)' })
  @Post('recurring-rules/:id/end')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(PERMISSION.EXPENSES_CONFIGURE)
  endRule(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.rules.end(this.ctx.requireTenantId(), id, user?.id ?? null);
  }

  // ── receipts ──────────────────────────────────────────────────────────── //

  @ApiOperation({
    summary: 'Upload an expense receipt (PDF, PNG, JPEG, WEBP) to private storage',
    description:
      'Returns the opaque `storageKey` to send as `receiptFileKey` in `POST /expenses`.',
  })
  @ApiConsumes('multipart/form-data')
  @Post('receipts')
  @RequirePermissions(PERMISSION.EXPENSES_CREATE)
  @UploadRateLimit()
  @UseInterceptors(FileInterceptor('file', { limits: UPLOAD_LIMITS }))
  uploadReceipt(@UploadedFile() file: UploadedFileLike | undefined) {
    if (!file) {
      throw new AppError(ErrorCode.BAD_REQUEST, {
        message: 'No file uploaded. Send the file under the field name "file".',
      });
    }
    if (file.size > MAX_UPLOAD_BYTES) {
      throw new AppError(ErrorCode.BAD_REQUEST, {
        message: `File exceeds the ${Math.round(MAX_UPLOAD_BYTES / 1024 / 1024)} MB limit.`,
      });
    }
    return this.expenses.uploadReceipt(this.ctx.requireTenantId(), file);
  }

  // ── the register ──────────────────────────────────────────────────────── //

  @ApiOperation({ summary: 'Expense register' })
  @Get()
  @RequireAnyPermission(PERMISSION.EXPENSES_READ, PERMISSION.EXPENSES_CREATE)
  list(@Query() dto: QueryExpensesDto, @CurrentUser() user: AuthenticatedUser) {
    return this.query.list(this.ctx.requireTenantId(), user, dto);
  }

  @ApiOperation({ summary: 'Record an expense (optionally paying it now)' })
  @Post()
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(PERMISSION.EXPENSES_CREATE)
  async create(
    @Body() dto: CreateExpenseDto,
    @Headers('idempotency-key') key: string | undefined,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    const tenantId = this.ctx.requireTenantId();
    return this.expenses.create(tenantId, dto, {
      key: requireIdempotencyKey(key),
      user,
      scope: await this.scope(tenantId, user),
    });
  }

  @ApiOperation({ summary: 'One expense with allocations, payments, reversals and history' })
  @Get(':id')
  @RequireAnyPermission(PERMISSION.EXPENSES_READ, PERMISSION.EXPENSES_CREATE)
  detail(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.query.detail(this.ctx.requireTenantId(), user, id);
  }

  @ApiOperation({ summary: 'Short-lived signed URL of the receipt' })
  @Get(':id/receipt')
  @RequireAnyPermission(PERMISSION.EXPENSES_READ, PERMISSION.EXPENSES_CREATE)
  async receipt(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    const tenantId = this.ctx.requireTenantId();
    return this.expenses.receiptUrl(tenantId, id, {
      user,
      scope: await this.scope(tenantId, user),
    });
  }

  @ApiOperation({ summary: 'Pay (part of) an expense' })
  @Post(':id/payments')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(PERMISSION.EXPENSES_MANAGE)
  async pay(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: PayExpenseDto,
    @Headers('idempotency-key') key: string | undefined,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    const tenantId = this.ctx.requireTenantId();
    return this.payments.pay(tenantId, id, dto, {
      key: requireIdempotencyKey(key),
      actorId: user?.id ?? null,
      scope: await this.scope(tenantId, user),
    });
  }

  @ApiOperation({ summary: 'Record a payee refund of a payment' })
  @Post(':id/payments/:paymentId/refund')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(PERMISSION.EXPENSES_MANAGE)
  async refund(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('paymentId', ParseUUIDPipe) paymentId: string,
    @Body() dto: RefundExpensePaymentDto,
    @Headers('idempotency-key') key: string | undefined,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    const tenantId = this.ctx.requireTenantId();
    return this.payments.refund(tenantId, id, paymentId, dto, {
      key: requireIdempotencyKey(key),
      actorId: user?.id ?? null,
      scope: await this.scope(tenantId, user),
    });
  }

  @ApiOperation({ summary: 'Void an unpaid expense' })
  @Post(':id/void')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(PERMISSION.EXPENSES_MANAGE)
  async void(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: VoidExpenseDto,
    @Headers('idempotency-key') key: string | undefined,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    const tenantId = this.ctx.requireTenantId();
    return this.expenses.void(tenantId, id, dto, {
      key: requireIdempotencyKey(key),
      user,
      scope: await this.scope(tenantId, user),
    });
  }

  @ApiOperation({ summary: 'Reverse all or part of an expense' })
  @Post(':id/reverse')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(PERMISSION.EXPENSES_MANAGE)
  async reverse(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: ReverseExpenseDto,
    @Headers('idempotency-key') key: string | undefined,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    const tenantId = this.ctx.requireTenantId();
    return this.expenses.reverse(tenantId, id, dto, {
      key: requireIdempotencyKey(key),
      user,
      scope: await this.scope(tenantId, user),
    });
  }
}
