import { Injectable, Logger } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { DataSource, EntityManager } from 'typeorm';

import {
  AppointmentPaymentStatus,
  AppointmentStatus,
  InvoicePaymentStatus,
  InvoiceSource,
} from '../../entities/enums';
import { AppError, ErrorCode } from '../../common/errors';
import { toCents } from '../../common/utils/money.util';
import { BranchScopeService } from '../../core/branch-scope/branch-scope.service';
import { QueueService } from '../../queue/queue.service';
import {
  VISIT_PAYMENT_EVENT,
  VisitPaymentCollectedEvent,
} from '../../events/visit-payment.events';
import {
  INVOICE_REFUSAL,
  buildVisitInvoiceDraft,
  bumpInvoiceDocumentVersion,
  issueInvoiceForAppointment,
  recordCounterPayment,
  recordSplitPayment,
  syncInvoiceBalance,
  type CounterPaymentResult,
  type SplitPaymentLine,
} from '../payments/invoice-collection';
import {
  draftInvoiceView,
  loadInvoiceView,
  type InvoiceView,
} from '../payments/invoice-view';
import {
  consumeInvoiceUnit,
  countCapturedInvoice,
} from '../payments/invoice-meter';
import { COLLECTED_PAYMENT_STATUSES_SQL } from '../payments/payment-status-sql';
import type { CounterPaymentMethod } from '../payments/payments.constants';
import type { CardType } from '../payments/card-types';
import {
  APPOINTMENT_AUDIT_ACTION,
  AppointmentAuditService,
} from './appointment-audit.service';
import { FeatureKey } from '../subscription-billing/feature-registry';
import { UsageService } from '../subscription-billing/usage.service';
import { AppointmentCaller } from './appointment.service';

/** Re-exported for callers that map a refusal reason (the same strings as before). */
export const VISIT_PAYMENT_REFUSAL = INVOICE_REFUSAL;

/** The only methods the checkout accepts: cash, or an in-clinic card (Visa) payment. */
export type CheckoutPaymentMethod = Extract<
  CounterPaymentMethod,
  'cash' | 'card'
>;

export interface CheckoutPaymentInput {
  method: CheckoutPaymentMethod;
  /** Major units, already validated as a positive decimal with at most 2 places. */
  amount: number;
  /** Card payments: the scheme the cashier selected. */
  cardType?: CardType;
  /** Cash payments: what the customer handed over (major units). */
  amountReceived?: number;
  /** Treasury destination of a card payment (spec 018, T060). */
  treasuryAccountId?: string;
  /** The branch whose cash box takes cash for a branchless invoice. */
  branchId?: string;
}

/** One line of a split payment (`recordSplitPayment`). */
export type SplitLineInput = SplitPaymentLine;

/** A payment as the checkout answers it. */
export interface CheckoutPaymentView {
  id: string;
  amount: number;
  method: CounterPaymentMethod;
  paidAt: Date | null;
  cardType: CardType | null;
  amountReceived: number | null;
  changeDue: number | null;
  /** `true` when the Idempotency-Key had already recorded this payment. */
  replay: boolean;
}

export interface VisitCheckoutPreview {
  appointmentId: string;
  appointmentStatus: AppointmentStatus;
  /** No invoice exists yet and the consultation is concluded: the modal can issue it. */
  issuable: boolean;
  /** A payment can be taken now (a balance is due and the visit is not insured). */
  collectable: boolean;
  /** Why the session cannot be ended / paid right now, when it cannot. */
  reason: string | null;
  /** The invoice as it is — or, before the session ends, as it WILL be issued. */
  invoice: InvoiceView;
}

export interface VisitCheckoutResult {
  appointmentId: string;
  /** `true` when THIS call issued the invoice. */
  invoiceCreated: boolean;
  /** The payment taken now; for a split, the first of `payments`. */
  payment: CheckoutPaymentView | null;
  /** Every payment taken by this call (one, or one per split line). */
  payments: CheckoutPaymentView[];
  invoice: InvoiceView;
}

export interface InvoicePaymentResult {
  payment: CheckoutPaymentView;
  payments: CheckoutPaymentView[];
  invoice: InvoiceView;
}

/** "Mark as paid" result — the response shape of `POST /appointments/:id/mark-paid`, unchanged. */
export interface VisitPaymentResult {
  appointmentId: string;
  /** NULL only for a legacy booking flagged PAID that has no payment row (never created here). */
  paymentId: string | null;
  paymentStatus: 'PAID';
  amount: number;
  currency: string;
  paidAt: Date | null;
  method: string | null;
  /** `true` when the visit was already paid and NOTHING was written by this call. */
  alreadyPaid: boolean;
}

interface LockedVisit {
  id: string;
  status: AppointmentStatus;
  payment_status: AppointmentPaymentStatus;
  total_amount: string | null;
  currency: string;
  branchId: string | null;
}

/**
 * The statuses a visit can be invoiced in: confirmed (before the consultation
 * begins), in progress, or completed. Invoicing is a FINANCIAL step that is
 * independent of the consultation lifecycle — it never reads or writes the
 * status, the clinical timestamps or the queue entry.
 */
const INVOICEABLE: readonly AppointmentStatus[] = [
  AppointmentStatus.CONFIRMED,
  AppointmentStatus.IN_PROGRESS,
  AppointmentStatus.COMPLETED,
];

/**
 * THE visit checkout: "issue the invoice, take the money" for a visit whose
 * consultation the doctor ALREADY concluded —
 * ONE backend use case behind the appointments page, the queue board, the
 * `mark-paid` shortcut and the further-payment route, so no screen carries its
 * own copy of the rules.
 *
 * ONE VISIT = ONE APPOINTMENT = ONE INVOICE (the queue board is a view of
 * appointments), however many instalments pay it. In one transaction it:
 *
 *  1. locks the appointment and applies tenant + branch scope (404 otherwise);
 *  2. refuses a visit that is not COMPLETED (409 CONSULTATION_NOT_CONCLUDED):
 *     checkout NEVER changes the appointment status or any clinical timestamp
 *     (started_at / completed_at feed consultation duration and doctor
 *     evaluation), only the doctor's existing completion flow does;
 *  3. issues the invoice from backend data only (`issueInvoiceForAppointment`);
 *  4. records the counter payment (`recordCounterPayment`) when one is due;
 *
 * so a failure at any step leaves the visit exactly as it was. Events, audit
 * and the PDF render run only after the commit.
 *
 * Nothing financial is read from the request: the amount is bounded by the
 * invoice's outstanding balance, which is derived from stored payments.
 */
@Injectable()
export class VisitCheckoutService {
  private readonly logger = new Logger(VisitCheckoutService.name);

  constructor(
    private readonly dataSource: DataSource,
    private readonly branchScope: BranchScopeService,
    private readonly audit: AppointmentAuditService,
    private readonly emitter: EventEmitter2,
    private readonly queue: QueueService,
    private readonly usage: UsageService,
  ) {}

  // ─────────────────────────────── Preview ──────────────────────────────── //

  /** What the invoice modal shows: backend figures, nothing written. */
  async preview(
    tenantId: string,
    _caller: AppointmentCaller,
    appointmentId: string,
  ): Promise<VisitCheckoutPreview> {
    const visit = await this.readVisit(
      this.dataSource,
      tenantId,
      appointmentId,
    );
    const liveInvoiceId = await this.findLiveInvoiceId(
      this.dataSource,
      tenantId,
      appointmentId,
    );

    const endable = INVOICEABLE.includes(visit.status);

    let invoice: InvoiceView;
    if (liveInvoiceId) {
      invoice = await loadInvoiceView(this.dataSource, tenantId, liveInvoiceId);
    } else if (endable) {
      invoice = draftInvoiceView(
        await buildVisitInvoiceDraft(
          this.dataSource.manager,
          tenantId,
          appointmentId,
        ),
      );
    } else {
      // Not endable and nothing issued: there is nothing to preview.
      throw this.notEndable(visit.status);
    }

    let reason: string | null = null;
    if (!endable)
      reason = this.notEndable(visit.status).publicContext?.reason as string;
    const collectable =
      reason === null &&
      !invoice.insured &&
      (invoice.paymentStatus === InvoicePaymentStatus.UNPAID ||
        invoice.paymentStatus === InvoicePaymentStatus.PARTIALLY_PAID) &&
      invoice.balanceDue > 0;
    return {
      appointmentId,
      appointmentStatus: visit.status,
      issuable: !liveInvoiceId && endable,
      collectable,
      reason,
      invoice,
    };
  }

  // ─────────────────────────────── Checkout ─────────────────────────────── //

  async checkout(
    tenantId: string,
    caller: AppointmentCaller,
    appointmentId: string,
    input: {
      payment?: CheckoutPaymentInput;
      /** A split payment; never together with `payment`. */
      payments?: SplitLineInput[];
      idempotencyKey: string;
    },
  ): Promise<VisitCheckoutResult> {
    this.assertOneKindOfPayment(input);
    let invoiceCreated = false;
    let taken: CounterPaymentResult[] = [];
    let invoiceId = '';
    let documentVersion: number | null = null;
    let branchId: string | null = null;

    await this.dataSource.transaction(async (manager) => {
      const visit = await this.lockVisit(manager, tenantId, appointmentId);
      branchId = visit.branchId;
      for (const line of input.payments ?? [input.payment]) {
        await this.assertRequestedBranch(tenantId, line?.branchId);
      }

      // 1. Invoicing is independent of the consultation: a confirmed, in
      //    progress or completed visit can be invoiced. No status change, no
      //    clinical timestamp write, no queue write happens anywhere below.
      if (!INVOICEABLE.includes(visit.status)) {
        throw this.notEndable(visit.status);
      }

      // 2. The invoice — issued once per visit, from backend data only.
      const issued = await issueInvoiceForAppointment(manager, {
        tenantId,
        appointmentId,
        source: InvoiceSource.VISIT,
        actorUserId: caller.id,
      });
      invoiceId = issued.invoiceId;
      invoiceCreated = issued.created;

      // 3. The money, when there is a balance to pay.
      const state = await syncInvoiceBalance(manager, tenantId, invoiceId);
      // Money already taken before this call (an online capture whose invoice
      // was not issued yet) must still be recorded: counted, never refused.
      const alreadyCollected = state.paidAmount > 0;
      if (input.payments) {
        ({ payments: taken } = await recordSplitPayment(manager, {
          tenantId,
          invoiceId,
          lines: input.payments,
          idempotencyKey: input.idempotencyKey,
          actorUserId: caller.id,
        }));
      } else if (input.payment) {
        taken = [
          await recordCounterPayment(manager, {
            tenantId,
            invoiceId,
            method: input.payment.method,
            amount: input.payment.amount,
            cardType: input.payment.cardType,
            amountReceived: input.payment.amountReceived,
            treasuryAccountId: input.payment.treasuryAccountId,
            branchId: input.payment.branchId,
            idempotencyKey: input.idempotencyKey,
            actorUserId: caller.id,
          }),
        ];
      }
      // No payment sent: the invoice is simply issued and stays UNPAID /
      // PARTIALLY_PAID; it is collected later (invoices/:id/payments).

      if (invoiceCreated || taken.some((p) => !p.replay)) {
        documentVersion = await bumpInvoiceDocumentVersion(
          manager,
          tenantId,
          invoiceId,
        );
      }
      if (invoiceCreated) {
        await this.meterInvoice(manager, tenantId, alreadyCollected);
      }
    });

    // After the commit: payment audit + event, PDF.
    for (const paid of taken) {
      if (paid.replay) continue;
      await this.afterPayment(
        tenantId,
        appointmentId,
        invoiceId,
        paid,
        caller.id,
        branchId,
      );
    }
    await this.enqueueRender(tenantId, invoiceId, documentVersion);

    const payments = taken.map((p) => this.toPayment(p));
    return {
      appointmentId,
      invoiceCreated,
      payment: payments[0] ?? null,
      payments,
      invoice: await loadInvoiceView(this.dataSource, tenantId, invoiceId),
    };
  }

  // ──────────────────────── Further (partial) payments ───────────────────── //

  /** Another instalment against the SAME invoice — never a new invoice. */
  async recordInvoicePayment(
    tenantId: string,
    caller: AppointmentCaller,
    invoiceId: string,
    input: {
      payment?: CheckoutPaymentInput;
      /** A split payment of the outstanding balance; never with `payment`. */
      payments?: SplitLineInput[];
      idempotencyKey: string;
    },
  ): Promise<InvoicePaymentResult> {
    this.assertOneKindOfPayment(input);
    let taken: CounterPaymentResult[] = [];
    let appointmentId: string | null = null;
    let branchId: string | null = null;
    let documentVersion: number | null = null;

    const assertAccess = async (inv: { branchId: string | null }) => {
      branchId = inv.branchId;
      await this.assertBranchAllowed(
        tenantId,
        inv.branchId,
        'Invoice not found',
      );
      for (const line of input.payments ?? [input.payment]) {
        await this.assertRequestedBranch(tenantId, line?.branchId);
      }
    };

    await this.dataSource.transaction(async (manager) => {
      if (input.payments) {
        ({ payments: taken } = await recordSplitPayment(manager, {
          tenantId,
          invoiceId,
          lines: input.payments,
          idempotencyKey: input.idempotencyKey,
          actorUserId: caller.id,
          assertAccess,
        }));
      } else {
        const one = input.payment!;
        taken = [
          await recordCounterPayment(manager, {
            tenantId,
            invoiceId,
            method: one.method,
            amount: one.amount,
            cardType: one.cardType,
            amountReceived: one.amountReceived,
            treasuryAccountId: one.treasuryAccountId,
            branchId: one.branchId,
            idempotencyKey: input.idempotencyKey,
            actorUserId: caller.id,
            assertAccess,
          }),
        ];
      }
      const [row]: Array<{ appointmentId: string | null }> =
        await manager.query(
          `SELECT "appointmentId" FROM "invoices" WHERE "id" = $1 AND "tenantId" = $2`,
          [invoiceId, tenantId],
        );
      appointmentId = row?.appointmentId ?? null;
      if (taken.some((p) => !p.replay)) {
        documentVersion = await bumpInvoiceDocumentVersion(
          manager,
          tenantId,
          invoiceId,
        );
      }
    });

    for (const paid of taken) {
      if (paid.replay) continue;
      await this.afterPayment(
        tenantId,
        appointmentId,
        invoiceId,
        paid,
        caller.id,
        branchId,
      );
    }
    await this.enqueueRender(tenantId, invoiceId, documentVersion);
    const payments = taken.map((p) => this.toPayment(p));
    return {
      payment: payments[0],
      payments,
      invoice: await loadInvoiceView(this.dataSource, tenantId, invoiceId),
    };
  }

  // ───────────────────────────── Mark as paid ───────────────────────────── //

  /**
   * "Mark as paid" for a COMPLETED visit: collects the WHOLE outstanding
   * balance in one payment (cash unless `method` says otherwise). The same
   * invoice/collection logic as the checkout; kept for its existing route and
   * response. Idempotent: a visit already paid answers `alreadyPaid` and
   * writes nothing.
   */
  async markPaid(
    tenantId: string,
    appointmentId: string,
    actorUserId: string,
    opts: { method?: CounterPaymentMethod; note?: string } = {},
  ): Promise<VisitPaymentResult> {
    const method = opts.method ?? 'cash';
    let payment: CounterPaymentResult | null = null;
    let invoiceId = '';
    let branchId: string | null = null;
    let documentVersion: number | null = null;

    const result = await this.dataSource.transaction(async (manager) => {
      const visit = await this.lockVisit(manager, tenantId, appointmentId);
      branchId = visit.branchId;

      // Already collected (counter or online)? Idempotent answer, no write.
      const existingId = await this.findLiveInvoiceId(
        manager,
        tenantId,
        appointmentId,
      );
      if (existingId) {
        const st = await syncInvoiceBalance(manager, tenantId, existingId);
        if (
          st.paymentStatus === InvoicePaymentStatus.PAID &&
          st.totalAmount > 0
        ) {
          return this.alreadyPaidResult(manager, tenantId, visit, existingId);
        }
      }

      if (visit.status !== AppointmentStatus.COMPLETED) {
        throw new AppError(ErrorCode.CONFLICT, {
          message: 'Only a completed visit can be marked as paid',
          publicContext: { reason: INVOICE_REFUSAL.NOT_COMPLETED },
        });
      }
      if (visit.payment_status === AppointmentPaymentStatus.INSURANCE) {
        throw new AppError(ErrorCode.CONFLICT, {
          message:
            'This visit is handled through the patient’s insurance, so no fee is collected here',
          publicContext: { reason: INVOICE_REFUSAL.INSURANCE },
        });
      }
      if (
        visit.payment_status === AppointmentPaymentStatus.REFUNDED ||
        visit.payment_status === AppointmentPaymentStatus.PARTIALLY_REFUNDED
      ) {
        throw new AppError(ErrorCode.CONFLICT, {
          message:
            'This visit’s payment was refunded and cannot be re-collected here',
          publicContext: { reason: INVOICE_REFUSAL.REFUNDED },
        });
      }
      if (!(toCents(visit.total_amount ?? 0) > 0)) {
        throw new AppError(ErrorCode.UNPROCESSABLE_ENTITY, {
          message: 'This visit has no consultation fee to collect',
          publicContext: { reason: INVOICE_REFUSAL.NO_FEE },
        });
      }

      const issued = await issueInvoiceForAppointment(manager, {
        tenantId,
        appointmentId,
        source: InvoiceSource.VISIT,
        actorUserId,
      });
      invoiceId = issued.invoiceId;
      const state = await syncInvoiceBalance(manager, tenantId, invoiceId);
      const alreadyCollected = state.paidAmount > 0;
      if (state.paymentStatus === InvoicePaymentStatus.PAID) {
        if (issued.created) {
          await this.meterInvoice(manager, tenantId, alreadyCollected);
        }
        return this.alreadyPaidResult(manager, tenantId, visit, invoiceId);
      }
      // The key names the balance being paid, so a retry of the same click
      // replays and a click after another instalment pays the new remainder.
      payment = await recordCounterPayment(manager, {
        tenantId,
        invoiceId,
        method,
        amount: state.balanceDue,
        idempotencyKey: `markpaid:${appointmentId}:${toCents(state.balanceDue)}`,
        actorUserId,
        note: opts.note,
      });
      if (!payment.replay) {
        documentVersion = await bumpInvoiceDocumentVersion(
          manager,
          tenantId,
          invoiceId,
        );
      }
      if (issued.created) {
        await this.meterInvoice(manager, tenantId, alreadyCollected);
      }
      return {
        appointmentId,
        paymentId: payment.paymentId,
        paymentStatus: 'PAID' as const,
        amount: payment.amount,
        currency: visit.currency,
        paidAt: payment.paidAt,
        method,
        alreadyPaid: payment.replay,
      };
    });

    const paid = payment as CounterPaymentResult | null;
    if (paid && !paid.replay) {
      await this.afterPayment(
        tenantId,
        appointmentId,
        invoiceId,
        paid,
        actorUserId,
        branchId,
      );
    }
    await this.enqueueRender(tenantId, invoiceId, documentVersion);
    return result;
  }

  // ───────────────────────────── internals ───────────────────────────────── //

  /**
   * One unit of the monthly invoice meter for an invoice this transaction
   * issued. Asked under APPOINTMENTS, which these routes require. A refusal
   * rolls back the invoice and any payment recorded with it.
   */
  private async meterInvoice(
    manager: EntityManager,
    tenantId: string,
    alreadyCollected: boolean,
  ): Promise<void> {
    if (alreadyCollected) {
      await countCapturedInvoice(this.usage, tenantId, manager);
      return;
    }
    await consumeInvoiceUnit(
      this.usage,
      tenantId,
      manager,
      FeatureKey.APPOINTMENTS,
    );
  }

  private async alreadyPaidResult(
    manager: EntityManager,
    tenantId: string,
    visit: LockedVisit,
    invoiceId: string,
  ): Promise<VisitPaymentResult> {
    const [first]: Array<{
      id: string;
      amount: string;
      paid_at: Date | null;
      payment_method: string | null;
      gateway: string | null;
    }> = await manager.query(
      `SELECT "id", "amount", "paid_at", "payment_method", "gateway"
         FROM "payments"
        WHERE "tenantId" = $1 AND "invoiceId" = $2 AND "deleted_at" IS NULL
          AND "status" IN (${COLLECTED_PAYMENT_STATUSES_SQL})
        ORDER BY "paid_at" ASC NULLS LAST
        LIMIT 1`,
      [tenantId, invoiceId],
    );
    return {
      appointmentId: visit.id,
      paymentId: first?.id ?? null,
      paymentStatus: 'PAID',
      amount: Number(visit.total_amount ?? 0),
      currency: visit.currency,
      paidAt: first?.paid_at ?? null,
      method: first?.payment_method ?? first?.gateway ?? null,
      alreadyPaid: true,
    };
  }

  private assertOneKindOfPayment(input: {
    payment?: CheckoutPaymentInput;
    payments?: SplitLineInput[];
  }): void {
    if (input.payment && input.payments) {
      throw new AppError(ErrorCode.UNPROCESSABLE_ENTITY, {
        message: 'Send one payment or a split payment, not both',
        publicContext: { reason: INVOICE_REFUSAL.SPLIT_INVALID_LINES },
      });
    }
  }

  private toPayment(p: CounterPaymentResult): CheckoutPaymentView {
    return {
      id: p.paymentId,
      amount: p.amount,
      method: p.method,
      paidAt: p.paidAt,
      cardType: p.cardType,
      amountReceived: p.amountReceived,
      changeDue: p.changeDue,
      replay: p.replay,
    };
  }

  /** Audit row + `visit.payment_collected` event — only for a NEW payment, after the commit. */
  private async afterPayment(
    tenantId: string,
    appointmentId: string | null,
    invoiceId: string,
    payment: CounterPaymentResult,
    actorUserId: string,
    branchId: string | null,
  ): Promise<void> {
    if (!appointmentId) return;
    await this.audit.record(
      APPOINTMENT_AUDIT_ACTION.PAYMENT_COLLECTED,
      tenantId,
      appointmentId,
      {
        paymentId: payment.paymentId,
        invoiceId,
        amount: payment.amount,
        method: payment.method,
        ...(payment.cardType ? { cardType: payment.cardType } : {}),
        ...(payment.amountReceived !== null
          ? {
              amountReceived: payment.amountReceived,
              changeDue: payment.changeDue,
            }
          : {}),
        balanceDue: payment.balance.balanceDue,
        paymentStatus: payment.balance.paymentStatus,
      },
      { actorUserId, branchId },
    );
    this.emitter.emit(
      VISIT_PAYMENT_EVENT.COLLECTED,
      new VisitPaymentCollectedEvent(
        tenantId,
        appointmentId,
        payment.paymentId,
      ),
    );
  }

  /** The PDF is best effort: a queue hiccup never undoes a committed payment. */
  private async enqueueRender(
    tenantId: string,
    invoiceId: string,
    documentVersion: number | null,
  ): Promise<void> {
    if (!invoiceId || documentVersion === null) return;
    try {
      await this.queue.enqueueAnalyticsInvoiceDocument({
        tenantId,
        invoiceId,
        documentVersion,
      });
    } catch (err) {
      this.logger.warn(
        `Invoice ${invoiceId} document render was not queued: ${(err as Error).message}`,
      );
    }
  }

  private notEndable(status: AppointmentStatus): AppError {
    return status === AppointmentStatus.PENDING_PAYMENT
      ? new AppError(ErrorCode.CONFLICT, {
          message:
            'This booking is awaiting confirmation and cannot be checked out yet',
          publicContext: { reason: 'AWAITING_CONFIRMATION', state: status },
        })
      : new AppError(ErrorCode.CONFLICT, {
          message: `A ${status} appointment has no session to end`,
          publicContext: { reason: 'VISIT_NOT_ENDABLE', state: status },
        });
  }

  /**
   * A cash-box branch named in the request is never trusted: a branch-restricted
   * caller may only name one of their own (403). Whether it is a live branch of
   * this clinic is checked where the money is booked.
   */
  private async assertRequestedBranch(
    tenantId: string,
    branchId: string | undefined,
  ): Promise<void> {
    if (!branchId) return;
    this.branchScope.assertBranchAllowed(
      await this.branchScope.resolveCurrent(tenantId),
      branchId,
    );
  }

  private async assertBranchAllowed(
    tenantId: string,
    branchId: string | null,
    notFoundMessage: string,
  ): Promise<void> {
    const scope = await this.branchScope.resolveCurrent(tenantId);
    // 404 for "not yours" exactly like a missing row: existence must not leak.
    if (!this.branchScope.isAllowed(scope, branchId ?? undefined)) {
      throw new AppError(ErrorCode.NOT_FOUND, { message: notFoundMessage });
    }
  }

  private async readVisit(
    db: DataSource | EntityManager,
    tenantId: string,
    appointmentId: string,
    lock = false,
  ): Promise<LockedVisit> {
    const rows: LockedVisit[] = await db.query(
      `SELECT "id", "status", "payment_status", "total_amount", "currency", "branchId"
         FROM "appointments"
        WHERE "id" = $1 AND "tenantId" = $2${lock ? ' FOR UPDATE' : ''}`,
      [appointmentId, tenantId],
    );
    const visit = rows[0];
    if (!visit) {
      throw new AppError(ErrorCode.NOT_FOUND, {
        message: 'Appointment not found',
      });
    }
    await this.assertBranchAllowed(
      tenantId,
      visit.branchId,
      'Appointment not found',
    );
    return visit;
  }

  /** Locks the visit row and applies the same tenant + branch visibility as every appointment write. */
  private lockVisit(
    manager: EntityManager,
    tenantId: string,
    appointmentId: string,
  ): Promise<LockedVisit> {
    return this.readVisit(manager, tenantId, appointmentId, true);
  }

  private async findLiveInvoiceId(
    db: DataSource | EntityManager,
    tenantId: string,
    appointmentId: string,
  ): Promise<string | null> {
    const rows: Array<{ id: string }> = await db.query(
      `SELECT "id" FROM "invoices"
        WHERE "tenantId" = $1 AND "appointmentId" = $2
          AND "source" <> 'MANUAL' AND "status" <> 'VOID' AND "deleted_at" IS NULL
        LIMIT 1`,
      [tenantId, appointmentId],
    );
    return rows[0]?.id ?? null;
  }
}
