import { createHash } from 'crypto';
import { Injectable, Logger } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, EntityManager, In, Repository } from 'typeorm';

import { Invoice } from '../../entities/Payments/Invoice';
import { Tenant } from '../../entities/SaaS-Core/Tenant';
import { TenantSetting } from '../../entities/SaaS-Core/TenantSetting';
import { Customer } from '../../entities/CRM/Customer';
import { Appointment } from '../../entities/Calendar&Appointments/Appointment';
import { InvoiceStatus, PaymentStatus } from '../../entities/enums';
import { AppError, ErrorCode } from '../../common/errors';
import { QueueService } from '../../queue/queue.service';
import type { BranchScope } from '../../core/branch-scope/branch-scope.service';
import { INVOICE_EVENT, InvoiceVoidedEvent } from '../../events/invoice.events';
import { toCents } from '../../common/utils/money.util';
import { dayRangeInZone, todayInZone } from '../analytics/analytics.constants';
import { queryReportingTimezone } from '../analytics/reporting-timezone.sql';
import { ActivityAuditService } from '../activity-log/activity-audit.service';
import { UsageService } from '../subscription-billing/usage.service';
import { scheduleFinanceCacheBust } from '../finance-periods/finance-cache-bust';
import { assertFinancialDateOpen } from '../finance-periods/period-lock';
import { recordTransition } from '../finance-periods/finance-transitions';

import {
  bumpInvoiceDocumentVersion,
  nextInvoiceNumber,
  syncInvoiceBalance,
} from './invoice-collection';
import {
  listInvoiceRows,
  listUninvoicedVisits,
  loadCustomerFinancials,
  receivablesAsOf,
  type Receivables,
} from './invoice-queries';
import { consumeInvoiceUnit } from './invoice-meter';
import { clinicCurrencyOrDefault } from '../tenant/tenant-locale.defaults';
import {
  applyInvoiceTax,
  isVatInvoicingActive,
  TAX_CURRENCY,
} from './apply-invoice-tax';
import { loadInvoiceZatcaSummary } from '../zatca/documents/zatca-invoice-summary';
import {
  loadInvoicePrintState,
  mayBeOwedToZatca,
} from '../zatca/documents/zatca-print-state';
import {
  cancelDocumentsForVoid,
  recordInvoiceObligation,
} from '../zatca/documents/zatca-document.hooks';
import { loadInvoiceView } from './invoice-view';
import { CAPTURED_PAYMENT_STATUSES_SQL } from './payment-status-sql';
import { PAYMENT_PURPOSE } from './payments.constants';

import { InvoiceItemService } from './invoice-item.service';
import { CreateInvoiceDto } from './dto/create-invoice.dto';
import { AddInvoiceItemsDto } from './dto/add-invoice-item.dto';
import { QueryInvoicesDto } from './dto/query-invoices.dto';
import { INVOICE_AUDIT_ACTION_VOIDED } from './invoice-audit.service';

/**
 * Invoices (`invoices`) — DRAFT → OPEN (finalized) → PAID/VOID/REFUNDED.
 *
 * Tenant-scoped via the `tenant` relation. Invoice numbers are generated per
 * tenant and protected by the entity's `(tenant, invoice_number)` unique
 * constraint. Totals are auto-calculated from line items. The Invoice entity has
 * no inverse items relation, so detail views compose items via InvoiceItemService.
 */
/** A null-branch (hand-made) invoice is visible only to a tenant-wide caller. */
function isBranchAllowed(scope: BranchScope, branchId: string | null): boolean {
  return (
    scope.branchIds === null ||
    (!!branchId && scope.branchIds.includes(branchId))
  );
}

/** What a VAT invoice cannot be: in another currency, or for nothing. */
function assertTaxInvoiceable(invoice: Invoice): void {
  if (invoice.currency !== TAX_CURRENCY) {
    throw new AppError(ErrorCode.UNPROCESSABLE_ENTITY, {
      message: `A VAT invoice must be in ${TAX_CURRENCY} (this one is in ${invoice.currency})`,
      publicContext: { reason: 'TAX_CURRENCY' },
    });
  }
  if (!(Number(invoice.total_amount) > 0)) {
    throw new AppError(ErrorCode.UNPROCESSABLE_ENTITY, {
      message: 'A VAT invoice needs at least one line with an amount',
      publicContext: { reason: 'TAX_NO_AMOUNT' },
    });
  }
}

@Injectable()
export class InvoiceService {
  private readonly logger = new Logger(InvoiceService.name);

  constructor(
    @InjectRepository(Invoice)
    private readonly invoices: Repository<Invoice>,
    @InjectRepository(TenantSetting)
    private readonly tenantSettings: Repository<TenantSetting>,
    private readonly dataSource: DataSource,
    private readonly itemsService: InvoiceItemService,
    private readonly queue: QueueService,
    private readonly emitter: EventEmitter2,
    private readonly activity: ActivityAuditService,
    private readonly usage: UsageService,
  ) {}

  /** Bumps the document version and enqueues a render — shared by finalize() and regenerateDocument(). */
  private async triggerDocumentRender(
    tenantId: string,
    invoice: Invoice,
  ): Promise<void> {
    invoice.document_version += 1;
    await this.invoices.save(invoice);
    await this.queue.enqueueAnalyticsInvoiceDocument({
      tenantId,
      invoiceId: invoice.id,
      documentVersion: invoice.document_version,
    });
  }

  async create(tenantId: string, dto: CreateInvoiceDto) {
    const id = await this.dataSource.transaction(async (manager) => {
      // CR-38 (same class as FIN-006 for payments): a customer / appointment named by the caller
      // must belong to THIS tenant. They were stored as bare FKs, so another tenant's id was
      // accepted and the invoice PDF then printed that patient's name, phone and email.
      if (dto.customerId) {
        const ok = await manager
          .getRepository(Customer)
          .count({ where: { id: dto.customerId, tenant: { id: tenantId } } });
        if (!ok) {
          throw new AppError(ErrorCode.NOT_FOUND, {
            message: 'Customer not found',
          });
        }
      }
      if (dto.appointmentId) {
        const ok = await manager.getRepository(Appointment).count({
          where: { id: dto.appointmentId, tenant: { id: tenantId } },
        });
        if (!ok) {
          throw new AppError(ErrorCode.NOT_FOUND, {
            message: 'Appointment not found',
          });
        }
      }
      const repo = manager.getRepository(Invoice);
      const invoiceNumber = await nextInvoiceNumber(manager, tenantId);
      // FR-I005 (T093) — snapshotted once, at creation, mirroring how
      // `Appointment.currency`/`booked_timezone` already snapshot their
      // context. A later change to `tenant_settings.currency` must never
      // rewrite an already-created invoice.
      const settings = await manager
        .getRepository(TenantSetting)
        .findOne({ where: { tenant: { id: tenantId } } });

      const invoice = await repo.save(
        repo.create({
          tenant: { id: tenantId } as Tenant,
          customer: dto.customerId
            ? ({ id: dto.customerId } as Customer)
            : undefined,
          appointment: dto.appointmentId
            ? ({ id: dto.appointmentId } as Appointment)
            : undefined,
          invoice_number: invoiceNumber,
          total_amount: 0,
          status: InvoiceStatus.DRAFT,
          // Same rule booking uses: a clinic without a settings row is billed
          // in the platform default, never a different currency (was 'USD').
          currency: clinicCurrencyOrDefault(settings?.currency),
        }),
      );

      if (dto.items?.length) {
        await this.itemsService.addItems(
          tenantId,
          invoice.id,
          dto.items,
          manager,
        );
        await this.itemsService.recalcTotal(tenantId, invoice.id, manager);
      }
      await consumeInvoiceUnit(this.usage, tenantId, manager);
      return invoice.id;
    });

    return this.getOne(tenantId, id);
  }

  /** The invoice, row-locked: issuing it and changing its lines must not overlap. */
  private async lockOne(
    manager: EntityManager,
    tenantId: string,
    id: string,
  ): Promise<Invoice> {
    const invoice = await manager.getRepository(Invoice).findOne({
      where: { id, tenant: { id: tenantId } },
      lock: { mode: 'pessimistic_write', tables: ['invoices'] },
    });
    if (!invoice) {
      throw new AppError(ErrorCode.NOT_FOUND, { message: 'Invoice not found' });
    }
    return invoice;
  }

  async addItems(tenantId: string, id: string, dto: AddInvoiceItemsDto) {
    await this.dataSource.transaction(async (manager) => {
      const invoice = await this.lockOne(manager, tenantId, id);
      if (invoice.status !== InvoiceStatus.DRAFT) {
        throw new AppError(ErrorCode.UNPROCESSABLE_ENTITY, {
          message: `Items can only be added to a DRAFT invoice (status: ${invoice.status})`,
        });
      }
      await this.itemsService.addItems(tenantId, id, dto.items, manager);
      await this.itemsService.recalcTotal(tenantId, id, manager);
    });

    return this.getOne(tenantId, id);
  }

  /** DRAFT → OPEN. Stamps `issued_at`, freezes the invoice for payment, and triggers T095's document render. */
  async finalize(tenantId: string, id: string) {
    await this.dataSource.transaction(async (manager) => {
      const invoice = await this.lockOne(manager, tenantId, id);
      if (invoice.status !== InvoiceStatus.DRAFT) {
        throw new AppError(ErrorCode.CONFLICT, {
          message: `Invoice is already ${invoice.status}`,
        });
      }
      const issuedAt = new Date();
      if (await isVatInvoicingActive(manager, tenantId, issuedAt)) {
        assertTaxInvoiceable(invoice);
      }
      await manager
        .getRepository(Invoice)
        .update(
          { id, tenant: { id: tenantId } },
          { status: InvoiceStatus.OPEN, issued_at: issuedAt },
        );
      await applyInvoiceTax(manager, tenantId, id);
      // Issued, so it is owed from now on. A zero total owes nothing already,
      // and syncing it would mark it PAID with nothing collected.
      if (Number(invoice.total_amount) > 0) {
        await syncInvoiceBalance(manager, tenantId, id);
        scheduleFinanceCacheBust(manager, tenantId);
      }
      await recordInvoiceObligation(manager, tenantId, id);
    });
    await this.triggerDocumentRender(tenantId, await this.findOne(tenantId, id));
    return this.getOne(tenantId, id);
  }

  /**
   * T096 (spec 014, US12, FR-I010) — forces a fresh render, e.g. after a
   * payment-state change. `invoices.manage` (see the controller): this is a
   * write action, not a read.
   */
  async regenerateDocument(tenantId: string, id: string) {
    const invoice = await this.findOne(tenantId, id);
    if (invoice.status === InvoiceStatus.DRAFT) {
      throw new AppError(ErrorCode.CONFLICT, {
        message: 'A draft invoice has no document to regenerate',
      });
    }
    await this.triggerDocumentRender(tenantId, invoice);
    return this.getOne(tenantId, id);
  }

  /**
   * T096 — the state the document routes need: DRAFT (409), rendered
   * version behind the trigger version (202 pending), or a ready key (200).
   */
  async getDocumentState(
    tenantId: string,
    id: string,
    scope?: BranchScope,
    format: 'a4' | 'receipt' = 'a4',
  ): Promise<
    | { state: 'draft' }
    | { state: 'pending'; zatca?: { status: string; reason: string | null } }
    | { state: 'ready'; documentKey: string }
  > {
    const invoice = await this.findOne(tenantId, id, scope);
    if (invoice.status === InvoiceStatus.DRAFT) return { state: 'draft' };
    // An invoice owed to ZATCA is not handed out before it has its QR code (spec 021), even if
    // an older rendering exists.
    if (mayBeOwedToZatca(invoice)) {
      const zatca = await loadInvoicePrintState(
        this.dataSource.manager,
        tenantId,
        id,
      );
      if (zatca && !zatca.printable) {
        return {
          state: 'pending',
          zatca: { status: zatca.status, reason: zatca.reason },
        };
      }
    }
    const [key, rendered] =
      format === 'receipt'
        ? [invoice.receipt_key, invoice.receipt_rendered_version]
        : [invoice.document_key, invoice.document_rendered_version];
    if (key && rendered === invoice.document_version) {
      return { state: 'ready', documentKey: key };
    }
    // The A4 document is rendered as invoices change; a receipt only on request.
    if (format === 'receipt') {
      await this.queue.enqueueInvoiceReceipt({
        tenantId,
        invoiceId: id,
        documentVersion: invoice.document_version,
      });
    }
    return { state: 'pending' };
  }

  /**
   * The Invoices tab: every invoice of the clinic (visit, online and hand-made),
   * filtered and branch-scoped, with its payment state. Raw SQL — one query for
   * the rows and their aggregates instead of N+1 relation loads.
   */
  async list(tenantId: string, query: QueryInvoicesDto, scope: BranchScope) {
    // A foreign branch filter is a refusal, not an empty list (spec 018 FR-071, quickstart S9).
    if (!isBranchAllowed(scope, query.branchId ?? null) && query.branchId) {
      throw new AppError(ErrorCode.PERMISSION_DENIED, {
        message: 'You can only access branches you are assigned to',
        publicContext: { reason: 'BRANCH_OUT_OF_SCOPE' },
      });
    }
    // Aging and zone-less date filters are clinic-local; only look the zone up when needed.
    const timezone =
      query.agingBucket || query.from || query.to
      ? await queryReportingTimezone(this.dataSource, tenantId)
      : undefined;
    return listInvoiceRows(this.dataSource, tenantId, query, scope, timezone);
  }

  /** "Completed, not invoiced": visits with a price and no live invoice, branch-scoped. */
  async uninvoicedVisits(
    tenantId: string,
    scope: BranchScope,
    page: { page: number; limit: number },
  ) {
    return listUninvoicedVisits(this.dataSource, tenantId, scope, page);
  }

  /**
   * Receivables as of a clinic-local date (default now): the ONE function the
   * Invoices tab and the Financial tab share. `currency` is the clinic's
   * reporting currency (the caller resolves it).
   */
  async receivables(
    tenantId: string,
    scope: BranchScope,
    currency: string,
    asOfDate?: string,
  ): Promise<Receivables> {
    const timezone = await queryReportingTimezone(this.dataSource, tenantId);
    const asOf = asOfDate ? dayRangeInZone(asOfDate, timezone).end : null;
    return receivablesAsOf(this.dataSource, {
      tenantId,
      currency,
      timezone,
      branchIds: scope.branchIds,
      // A date that has not ended yet is "now": the stored balances.
      asOf: asOf && asOf.getTime() < Date.now() ? asOf : null,
    });
  }

  /**
   * Voids an UNPAID clinic invoice (OD-3, task T042). Everything happens under
   * the invoice row lock in one transaction: eligibility, the period check, the
   * state change, the balance re-sync and the audit transition. Retry-safe: the
   * Idempotency-Key is stored (hashed, tenant-namespaced) on the transition, so
   * the same key + reason replays the original outcome and the same key with
   * another reason is a 409 `KEY_REUSED`.
   *
   * Refused (409 `INVALID_STATE`) when the invoice is already void, is a DRAFT
   * (nothing was issued), or holds / has ever held a captured payment — write-off
   * of a partly paid balance is out of scope (OD-3). The date is checked against
   * the financial period lock (`PERIOD_CLOSED` when today's month is closed).
   */
  async voidInvoice(
    tenantId: string,
    id: string,
    args: {
      reason: string;
      idempotencyKey: string;
      actorUserId: string | null;
      scope: BranchScope;
    },
  ) {
    const reason = args.reason.trim();
    if (reason.length < 3) {
      throw new AppError(ErrorCode.REASON_REQUIRED);
    }
    const keyHash = createHash('sha256')
      .update(`${tenantId}:${args.idempotencyKey}`)
      .digest('hex');

    const outcome = await this.dataSource.transaction(async (m) => {
      const [inv]: Array<{
        id: string;
        status: InvoiceStatus;
        branchId: string | null;
        appointmentId: string | null;
        balance_due: string;
      }> = await m.query(
        `SELECT i."id", i."status", i."branchId", i."appointmentId", i."balance_due"
           FROM "invoices" i
          WHERE i."id" = $1 AND i."tenantId" = $2 AND i."deleted_at" IS NULL
            FOR UPDATE`,
        [id, tenantId],
      );
      if (!inv || !isBranchAllowed(args.scope, inv.branchId)) {
        throw new AppError(ErrorCode.NOT_FOUND, {
          message: 'Invoice not found',
        });
      }

      // Replay of an attempt this key already completed.
      const [prior]: Array<{ reason: string | null }> = await m.query(
        `SELECT "reason" FROM "finance_state_transitions"
          WHERE "tenantId" = $1 AND "entity_type" = 'invoice' AND "entity_id" = $2
            AND "metadata"->>'keyHash' = $3
          LIMIT 1`,
        [tenantId, id, keyHash],
      );
      if (prior) {
        if ((prior.reason ?? '') !== reason) {
          throw new AppError(ErrorCode.KEY_REUSED);
        }
        return { replay: true as const, clearedMinor: 0, branchId: inv.branchId, version: 0 };
      }

      if (inv.status === InvoiceStatus.VOID) {
        throw new AppError(ErrorCode.INVALID_STATE, {
          message: 'This invoice is already void',
          publicContext: { reason: 'INVOICE_ALREADY_VOID' },
        });
      }
      if (inv.status === InvoiceStatus.DRAFT) {
        throw new AppError(ErrorCode.INVALID_STATE, {
          message: 'A draft invoice was never issued, so there is nothing to void',
          publicContext: { reason: 'INVOICE_NOT_ISSUED' },
        });
      }

      // Money that was ever taken for this invoice — including a booking payment
      // not yet linked to it, which `syncInvoiceBalance` would adopt.
      const taken: unknown[] = await m.query(
        `SELECT 1 FROM "payments" p
          WHERE p."tenantId" = $1 AND p."deleted_at" IS NULL
            AND p."status" IN (${CAPTURED_PAYMENT_STATUSES_SQL})
            AND (p."invoiceId" = $2
                 OR ($3::uuid IS NOT NULL AND p."appointmentId" = $3::uuid
                     AND p."invoiceId" IS NULL
                     AND p."purpose" = '${PAYMENT_PURPOSE.BOOKING}'))
          LIMIT 1`,
        [tenantId, id, inv.appointmentId],
      );
      if (taken.length > 0) {
        throw new AppError(ErrorCode.INVALID_STATE, {
          message:
            'This invoice has a payment on it, so it cannot be voided. Refund the payment instead',
          publicContext: { reason: 'INVOICE_HAS_PAYMENTS' },
        });
      }

      const timezone = await queryReportingTimezone(m, tenantId);
      await assertFinancialDateOpen(m, tenantId, todayInZone(timezone), 'refuse');

      await cancelDocumentsForVoid(m, tenantId, id, args.actorUserId);

      // A still-open online attempt must not stay payable on a void invoice.
      await m.query(
        `UPDATE "payments"
            SET "status" = '${PaymentStatus.FAILED}', "failure_reason" = 'Invoice voided'
          WHERE "tenantId" = $1 AND "invoiceId" = $2 AND "status" = 'PENDING'`,
        [tenantId, id],
      );
      await m.query(
        `UPDATE "invoices"
            SET "status" = '${InvoiceStatus.VOID}', "voided_at" = now(),
                "void_reason" = $3, "voided_by_user_id" = $4
          WHERE "id" = $1 AND "tenantId" = $2`,
        [id, tenantId, reason, args.actorUserId],
      );
      // Re-derives the stored balance (a void invoice owes nothing).
      await syncInvoiceBalance(m, tenantId, id);
      const version = await bumpInvoiceDocumentVersion(m, tenantId, id);
      await recordTransition(m, tenantId, {
        entityType: 'invoice',
        entityId: id,
        fromStatus: inv.status,
        toStatus: InvoiceStatus.VOID,
        actorId: args.actorUserId,
        reason,
        metadata: { keyHash, balanceCleared: Number(inv.balance_due) },
      });
      scheduleFinanceCacheBust(m, tenantId);
      return {
        replay: false as const,
        clearedMinor: toCents(inv.balance_due),
        branchId: inv.branchId,
        version,
      };
    });

    if (!outcome.replay) {
      this.emitter.emit(
        INVOICE_EVENT.VOIDED,
        new InvoiceVoidedEvent(tenantId, id, outcome.clearedMinor),
      );
      await this.activity.record({
        tenantId,
        action: INVOICE_AUDIT_ACTION_VOIDED,
        entityType: 'Invoice',
        entityId: id,
        actorUserId: args.actorUserId,
        branchId: outcome.branchId,
        before: { status: 'OPEN' },
        after: { status: 'VOID' },
      });
      try {
        await this.queue.enqueueAnalyticsInvoiceDocument({
          tenantId,
          invoiceId: id,
          documentVersion: outcome.version,
        });
      } catch (err) {
        // The PDF re-render is best effort; the void itself is committed.
        this.logger.warn(
          `Invoice ${id} voided but its document render was not queued: ${(err as Error)?.message}`,
        );
      }
    }
    return { replay: outcome.replay, invoice: await this.getView(tenantId, id, args.scope) };
  }

  /**
   * One invoice as the backend stores it: lines, totals, paid, balance and the
   * full payment history. A foreign or out-of-branch invoice is a 404.
   */
  async getView(tenantId: string, id: string, scope: BranchScope) {
    const view = await loadInvoiceView(this.dataSource, tenantId, id);
    if (!isBranchAllowed(scope, view.branchId)) {
      throw new AppError(ErrorCode.NOT_FOUND, { message: 'Invoice not found' });
    }
    return {
      ...view,
      zatca: await loadInvoiceZatcaSummary(this.dataSource.manager, tenantId, id),
    };
  }

  /** A patient's invoiced / paid / outstanding totals with their invoice and payment history. */
  async customerFinancials(
    tenantId: string,
    customerId: string,
    scope: BranchScope,
  ) {
    return loadCustomerFinancials(this.dataSource, tenantId, customerId, scope);
  }

  /** Invoice with its composed line items (entity has no inverse relation). */
  async getOne(tenantId: string, id: string, scope?: BranchScope) {
    const invoice = await this.findOne(tenantId, id, scope);
    const items = await this.itemsService.listForInvoice(tenantId, id);
    return { ...invoice, items };
  }

  /**
   * `scope` (spec 018, R15): a branch-restricted caller reaches only invoices of
   * their own branches — one outside them is a 404, like a foreign one. A
   * hand-made invoice has no branch, so only clinic-wide callers reach it.
   * Internal callers pass no scope and are unchanged.
   */
  async findOne(
    tenantId: string,
    id: string,
    scope?: BranchScope,
  ): Promise<Invoice> {
    const invoice = await this.invoices.findOne({
      where: {
        id,
        tenant: { id: tenantId },
        ...(scope && scope.branchIds !== null
          ? { branch: { id: In(scope.branchIds) } }
          : {}),
      },
    });
    if (!invoice) {
      throw new AppError(ErrorCode.NOT_FOUND, { message: 'Invoice not found' });
    }
    return invoice;
  }
}
