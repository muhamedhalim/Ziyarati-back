import { createHash } from 'crypto';
import { Injectable, Logger } from '@nestjs/common';
import { DataSource, EntityManager } from 'typeorm';

import { RefundItem } from '../../entities/Payments/RefundItem';
import { Refund } from '../../entities/Payments/Refund';
import { InvoiceItem } from '../../entities/Payments/InvoiceItem';
import { Tenant } from '../../entities/SaaS-Core/Tenant';
import { InvoiceStatus, PaymentStatus } from '../../entities/enums';
import { AppError, ErrorCode } from '../../common/errors';
import { fromCents, toCents } from '../../common/utils/money.util';
import type { BranchScope } from '../../core/branch-scope/branch-scope.service';

import {
  lineNetCents,
  planRefund,
  type RefundPlan,
} from './invoice-refund-math';
import { loadInvoiceView, type InvoiceView } from './invoice-view';
import { CAPTURED_PAYMENT_STATUSES_SQL } from './payment-status-sql';
import { counterLegRefundAccountId } from './refund-payout-account';
import {
  CLINIC_REVENUE_PURPOSES,
  COUNTER_PAYMENT_GATEWAY,
  REFUND_STATUS,
  isPlatformRevenuePurpose,
  type PaymentPurpose,
} from './payments.constants';
import {
  RefundService,
  type RefundIntent,
  type SettledIntent,
} from './refund.service';
import type { CreateInvoiceRefundDto } from './dto/invoice-refund.dto';

/** Machine-readable half of a refusal (`publicContext.reason`). */
export const INVOICE_REFUND_REFUSAL = {
  NO_INVOICE: 'REFUND_NO_INVOICE',
  ITEM_NOT_ON_INVOICE: 'REFUND_ITEM_NOT_ON_INVOICE',
  ITEM_ALREADY_REFUNDED: 'REFUND_ITEM_ALREADY_REFUNDED',
  NOTHING_REFUNDABLE: 'REFUND_NOTHING_REFUNDABLE',
  QUOTE_CHANGED: 'REFUND_QUOTE_CHANGED',
} as const;

/** Why the screen cannot refund by service (it then refunds an amount instead). */
export type InvoiceRefundUnavailable =
  | 'NO_INVOICE'
  | 'NOT_ISSUED'
  | 'NO_SERVICE_LINES';

/** A refund that holds or has returned money — it counts against what is left. */
const HOLDING_SQL = `'${REFUND_STATUS.PENDING}', '${REFUND_STATUS.SUCCEEDED}'`;

const CLINIC_PURPOSES_SQL = CLINIC_REVENUE_PURPOSES.map((p) => `'${p}'`).join(
  ', ',
);

const PG_UNIQUE_VIOLATION = '23505';

export interface RefundableItem {
  id: string;
  description: string;
  quantity: number;
  unitPrice: number;
  originalUnitPrice: number | null;
  totalPrice: number;
  /** The line's share of the invoice total — the most that can ever be returned for it. */
  netAmount: number;
  refundedAmount: number;
  refundableAmount: number;
  status: 'AVAILABLE' | 'PARTIALLY_REFUNDED' | 'REFUNDED';
}

export interface InvoiceRefundHistoryEntry {
  id: string;
  amount: number;
  status: string;
  reason: string | null;
  createdAt: Date;
  completedAt: Date | null;
  /** Empty for a refund made by amount, without naming services. */
  services: string[];
}

export interface InvoiceRefundContext {
  available: boolean;
  unavailableReason: InvoiceRefundUnavailable | null;
  invoice: InvoiceView | null;
  items: RefundableItem[];
  totals: {
    invoiceTotal: number;
    paid: number;
    /** Returned, or being returned (pending). */
    refunded: number;
    refundable: number;
    /** The part of `refunded` that names no service. */
    unattributedRefunded: number;
  };
  /** True when some of the money still held was taken at the clinic. */
  hasCounterMoney: boolean;
  history: InvoiceRefundHistoryEntry[];
}

export interface InvoiceRefundQuote {
  currency: string;
  amount: number;
  selectedAmount: number;
  capped: boolean;
  lines: Array<{ invoiceItemId: string; description: string; amount: number }>;
  legs: Array<{
    paymentId: string;
    method: string;
    channel: 'COUNTER' | 'ONLINE';
    amount: number;
  }>;
}

export interface InvoiceRefundResult {
  invoiceId: string;
  invoiceNumber: string;
  currency: string;
  amount: number;
  /** PARTIAL = some of the money went back and some was declined. */
  status: 'SUCCEEDED' | 'PENDING' | 'PARTIAL';
  refunds: Array<{
    id: string;
    paymentId: string;
    amount: number;
    status: string;
    items: Array<{ invoiceItemId: string; amount: number }>;
  }>;
  /** `true` when the Idempotency-Key had already recorded this refund. */
  replay: boolean;
}

interface SourcePayment {
  id: string;
  gateway: string | null;
  method: string;
  amountCents: number;
  /** Returned or pending. */
  holdingCents: number;
  availableCents: number;
}

interface LoadedLine {
  id: string;
  description: string;
  quantity: number;
  unitPrice: number;
  originalUnitPrice: number | null;
  totalPrice: number;
  netCents: number;
  refundedCents: number;
  remainingCents: number;
}

interface LoadedInvoice {
  id: string;
  number: string;
  currency: string;
  status: InvoiceStatus;
  totalCents: number;
}

interface LoadedState {
  invoice: LoadedInvoice | null;
  unavailable: InvoiceRefundUnavailable | null;
  /** The payment the screen was opened from comes first. */
  payments: SourcePayment[];
  lines: LoadedLine[];
}

/**
 * Refunding an INVOICE by service.
 *
 * A refund is still what it always was — a `refunds` row against one payment,
 * admitted, sent to the gateway and completed by the same code as every other
 * refund (`RefundService` / `RefundCompletionService`). This service adds which
 * invoice and which lines it is for:
 *
 *  - the amount is computed here from the stored invoice, payments and refunds;
 *    the client only names the lines;
 *  - an invoice paid in several instalments is refunded by one `refunds` row per
 *    payment that gives money back;
 *  - concurrent requests serialise on the invoice's payment rows (then the
 *    invoice row — the same payment-then-invoice order completion uses), so a
 *    line can never be refunded twice and no payment can be overdrawn;
 *  - the invoice's own content (number, lines, prices, totals) is never written.
 */
@Injectable()
export class InvoiceRefundService {
  private readonly logger = new Logger(InvoiceRefundService.name);

  constructor(
    private readonly dataSource: DataSource,
    private readonly refunds: RefundService,
  ) {}

  /** Everything the refund screen shows. Read-only. */
  async context(
    tenantId: string,
    paymentId: string,
    scope: BranchScope,
  ): Promise<InvoiceRefundContext> {
    const m = this.dataSource.manager;
    const state = await this.load(m, tenantId, paymentId, scope, false);
    const { invoice } = state;
    if (!invoice) {
      return {
        available: false,
        unavailableReason: state.unavailable,
        invoice: null,
        items: [],
        totals: {
          invoiceTotal: 0,
          paid: 0,
          refunded: 0,
          refundable: 0,
          unattributedRefunded: 0,
        },
        hasCounterMoney: false,
        history: [],
      };
    }

    const sum = (values: number[]) => values.reduce((a, b) => a + b, 0);
    const paid = sum(state.payments.map((p) => p.amountCents));
    const refunded = sum(state.payments.map((p) => p.holdingCents));
    const refundable = sum(state.payments.map((p) => p.availableCents));
    const attributed = sum(state.lines.map((l) => l.refundedCents));

    return {
      available: state.unavailable === null,
      unavailableReason: state.unavailable,
      invoice: await this.invoiceView(m, tenantId, invoice.id),
      items: state.lines.map((l) => ({
        id: l.id,
        description: l.description,
        quantity: l.quantity,
        unitPrice: l.unitPrice,
        originalUnitPrice: l.originalUnitPrice,
        totalPrice: l.totalPrice,
        netAmount: fromCents(l.netCents),
        refundedAmount: fromCents(l.refundedCents),
        refundableAmount: fromCents(l.remainingCents),
        status:
          l.remainingCents === 0 && l.refundedCents > 0
            ? 'REFUNDED'
            : l.refundedCents > 0
              ? 'PARTIALLY_REFUNDED'
              : 'AVAILABLE',
      })),
      totals: {
        invoiceTotal: fromCents(invoice.totalCents),
        paid: fromCents(paid),
        refunded: fromCents(refunded),
        refundable: fromCents(refundable),
        unattributedRefunded: fromCents(Math.max(refunded - attributed, 0)),
      },
      hasCounterMoney: state.payments.some(
        (p) => p.availableCents > 0 && p.gateway === COUNTER_PAYMENT_GATEWAY,
      ),
      history: await this.history(m, tenantId, invoice.id),
    };
  }

  /** What refunding these lines would return, and from which payments. Read-only. */
  async quote(
    tenantId: string,
    paymentId: string,
    itemIds: string[],
    scope: BranchScope,
  ): Promise<InvoiceRefundQuote> {
    const state = await this.load(
      this.dataSource.manager,
      tenantId,
      paymentId,
      scope,
      false,
    );
    const { plan, invoice } = this.plan(state, itemIds);
    const lines = new Map(state.lines.map((l) => [l.id, l]));
    const payments = new Map(state.payments.map((p) => [p.id, p]));
    return {
      currency: invoice.currency,
      amount: fromCents(plan.totalCents),
      selectedAmount: fromCents(plan.selectedCents),
      capped: plan.capped,
      lines: plan.lines.map((l) => ({
        invoiceItemId: l.invoiceItemId,
        description: lines.get(l.invoiceItemId)!.description,
        amount: fromCents(l.amountCents),
      })),
      legs: plan.legs.map((leg) => {
        const p = payments.get(leg.paymentId)!;
        return {
          paymentId: leg.paymentId,
          method: p.method,
          channel: p.gateway === COUNTER_PAYMENT_GATEWAY ? 'COUNTER' : 'ONLINE',
          amount: fromCents(leg.amountCents),
        };
      }),
    };
  }

  async create(
    tenantId: string,
    dto: CreateInvoiceRefundDto,
    args: { idempotencyKey: string; userId?: string; scope: BranchScope },
  ): Promise<InvoiceRefundResult> {
    const keyHash = sha256(`${tenantId}:${args.idempotencyKey}`).slice(0, 40);
    const keyPrefix = `inv:${keyHash}:`;
    const requestHash = sha256(
      JSON.stringify([
        dto.paymentId,
        [...dto.itemIds].sort(),
        toCents(dto.expectedAmount),
        dto.reason ?? null,
        dto.treasuryAccountId ?? null,
      ]),
    );

    // ── Phase 1: one transaction — lock, validate, persist EVERY pending refund ──
    let persisted: {
      invoice: LoadedInvoice;
      intents: RefundIntent[];
      refundIds: string[];
      replay: boolean;
      /** Legs no gateway takes part in, completed by the same transaction. */
      settled: SettledIntent[];
    };
    try {
      persisted = await this.dataSource.transaction(async (m) => {
        const state = await this.load(
          m,
          tenantId,
          dto.paymentId,
          args.scope,
          true,
        );

        // Looked up AFTER the locks: a concurrent duplicate has committed by now.
        const prior: Array<{ id: string; request_hash: string | null }> =
          await m.query(
            `SELECT "id", "request_hash" FROM "refunds"
              WHERE "tenantId" = $1 AND starts_with("idempotency_key", $2)`,
            [tenantId, keyPrefix],
          );
        if (prior.length > 0 && state.invoice) {
          if (prior.some((r) => r.request_hash !== requestHash)) {
            throw new AppError(ErrorCode.KEY_REUSED);
          }
          return {
            invoice: state.invoice,
            intents: [],
            refundIds: prior.map((r) => r.id),
            replay: true,
            settled: [],
          };
        }

        const { plan, invoice } = this.plan(state, dto.itemIds);
        if (plan.totalCents !== toCents(dto.expectedAmount)) {
          throw new AppError(ErrorCode.CONFLICT, {
            message:
              'The refundable amount changed. Review the refund and confirm again',
            publicContext: {
              reason: INVOICE_REFUND_REFUSAL.QUOTE_CHANGED,
              amount: fromCents(plan.totalCents),
            },
          });
        }

        const isCounter = (paymentId: string) =>
          state.payments.find((p) => p.id === paymentId)?.gateway ===
          COUNTER_PAYMENT_GATEWAY;
        if (
          dto.treasuryAccountId &&
          !plan.legs.some((leg) => isCounter(leg.paymentId))
        ) {
          throw new AppError(ErrorCode.UNPROCESSABLE_ENTITY, {
            message:
              'Online payments refund from gateway clearing; no account can be chosen',
          });
        }

        const intents: RefundIntent[] = [];
        for (const [index, leg] of plan.legs.entries()) {
          // The SAME admission every refund goes through: payment status,
          // remaining balance, platform-purchase refusal, treasury account.
          const intent = await this.refunds.persistIntent(
            m,
            tenantId,
            {
              paymentId: leg.paymentId,
              amount: fromCents(leg.amountCents),
              reason: dto.reason,
              idempotencyKey: `${keyPrefix}${index}`,
              // Per leg: cash goes back out of the drawer, card / bank-transfer
              // money out of the bank it went into (split payments).
              treasuryAccountId: isCounter(leg.paymentId)
                ? await counterLegRefundAccountId(
                    m,
                    tenantId,
                    {
                      paymentId: leg.paymentId,
                      method:
                        state.payments.find((p) => p.id === leg.paymentId)
                          ?.method ?? null,
                    },
                    dto.treasuryAccountId,
                    { currency: invoice.currency, scope: args.scope },
                  )
                : undefined,
            },
            args.userId,
            { link: { invoiceId: invoice.id, requestHash }, scope: args.scope },
          );
          intents.push(intent);

          const repo = m.getRepository(RefundItem);
          await repo.save(
            leg.lines.map((line) =>
              repo.create({
                tenant: { id: tenantId } as Tenant,
                refund: { id: intent.refundId } as Refund,
                invoiceItem: { id: line.invoiceItemId } as InvoiceItem,
                amount: fromCents(line.amountCents),
              }),
            ),
          );
        }
        // Counter legs have nothing to wait for: each one's ledger row and
        // account debit commit with the refunds themselves, or nothing does.
        const settled: SettledIntent[] = [];
        for (const intent of intents) {
          if (intent.gatewayPaymentId) continue;
          settled.push(
            await this.refunds.settleIntent(m, tenantId, intent, {
              success: true,
              status: 'succeeded',
            }),
          );
        }
        return {
          invoice,
          intents,
          refundIds: intents.map((i) => i.refundId),
          replay: false,
          settled,
        };
      });
    } catch (err) {
      // The key was taken meanwhile by a request for a DIFFERENT invoice.
      if ((err as { code?: string })?.code === PG_UNIQUE_VIOLATION) {
        throw new AppError(ErrorCode.KEY_REUSED);
      }
      throw err;
    }

    for (const leg of persisted.settled) {
      this.refunds.announce(leg);
    }

    // ── Phases 2 and 3, per online payment: gateway outside any lock, then complete ──
    let firstError: unknown;
    for (const intent of persisted.intents) {
      if (!intent.gatewayPaymentId) continue;
      try {
        await this.refunds.executeIntent(tenantId, intent, dto.reason);
      } catch (err) {
        // Left PENDING (it keeps holding its amount and lines) for the webhook /
        // reaper, exactly like a single refund whose gateway call broke.
        firstError ??= err;
        this.logger.error(
          `Refund ${intent.refundId} could not be finalised: ${(err as Error).message}`,
        );
      }
    }
    if (firstError && persisted.intents.length === 1) throw firstError;

    return this.result(tenantId, persisted);
  }

  // ───────────────────────────── internals ──────────────────────────────── //

  private plan(
    state: LoadedState,
    itemIds: string[],
  ): { plan: RefundPlan; invoice: LoadedInvoice } {
    const { invoice } = state;
    if (!invoice || state.unavailable) {
      throw new AppError(ErrorCode.UNPROCESSABLE_ENTITY, {
        message: 'This payment has no invoice with services to refund',
        publicContext: { reason: INVOICE_REFUND_REFUSAL.NO_INVOICE },
      });
    }
    const wanted = new Set(itemIds);
    // Invoice order, not request order: the same selection always plans the same.
    const selected = state.lines.filter((l) => wanted.has(l.id));
    if (selected.length !== wanted.size) {
      throw new AppError(ErrorCode.UNPROCESSABLE_ENTITY, {
        message: 'A selected service is not on this invoice',
        publicContext: { reason: INVOICE_REFUND_REFUSAL.ITEM_NOT_ON_INVOICE },
      });
    }
    const spent = selected.filter((l) => l.remainingCents <= 0);
    if (spent.length > 0) {
      throw new AppError(ErrorCode.CONFLICT, {
        message: 'A selected service has already been refunded',
        publicContext: {
          reason: INVOICE_REFUND_REFUSAL.ITEM_ALREADY_REFUNDED,
          itemIds: spent.map((l) => l.id),
        },
      });
    }
    const plan = planRefund(
      selected.map((l) => ({
        invoiceItemId: l.id,
        amountCents: l.remainingCents,
      })),
      state.payments.map((p) => ({
        paymentId: p.id,
        availableCents: p.availableCents,
      })),
    );
    if (plan.totalCents <= 0) {
      throw new AppError(ErrorCode.CONFLICT, {
        message: 'There is no collected money left to refund on this invoice',
        publicContext: { reason: INVOICE_REFUND_REFUSAL.NOTHING_REFUNDABLE },
      });
    }
    return { plan, invoice };
  }

  /**
   * The stored facts a refund is computed from. With `lock`, the invoice's
   * captured payments and then the invoice are locked first, so everything read
   * afterwards is current until the transaction ends.
   */
  private async load(
    m: EntityManager,
    tenantId: string,
    paymentId: string,
    scope: BranchScope,
    lock: boolean,
  ): Promise<LoadedState> {
    const [source]: Array<{
      invoiceId: string | null;
      purpose: string;
      branch_id: string | null;
    }> = await m.query(
      `SELECT p."invoiceId", p."purpose",
              COALESCE(p."branchId", a."branchId") AS branch_id
         FROM "payments" p
         LEFT JOIN "appointments" a ON a."id" = p."appointmentId"
        WHERE p."id" = $1 AND p."tenantId" = $2 AND p."deleted_at" IS NULL`,
      [paymentId, tenantId],
    );
    // 404 for "not yours" exactly like a missing row: existence must not leak.
    if (!source || !branchAllowed(scope, source.branch_id)) {
      throw new AppError(ErrorCode.NOT_FOUND, { message: 'Payment not found' });
    }
    if (isPlatformRevenuePurpose(source.purpose as PaymentPurpose)) {
      throw AppError.forbidden(
        ErrorCode.FORBIDDEN,
        'Platform purchases cannot be refunded from the clinic account',
      );
    }
    const none = (unavailable: InvoiceRefundUnavailable): LoadedState => ({
      invoice: null,
      unavailable,
      payments: [],
      lines: [],
    });
    const invoiceId = source.invoiceId;
    if (!invoiceId) return none('NO_INVOICE');

    // Payments BEFORE the invoice: the order refund completion locks them in.
    // Captured rows only — a pending attempt is written under the invoice lock.
    const paymentsFrom = `FROM "payments" p
        WHERE p."tenantId" = $1 AND p."invoiceId" = $2 AND p."deleted_at" IS NULL
          AND p."status" IN (${CAPTURED_PAYMENT_STATUSES_SQL})
          AND p."purpose" IN (${CLINIC_PURPOSES_SQL})`;
    if (lock) {
      await m.query(
        `SELECT p."id" ${paymentsFrom} ORDER BY p."id" FOR UPDATE`,
        [tenantId, invoiceId],
      );
    }

    const [invoice]: Array<{
      id: string;
      invoice_number: string;
      currency: string;
      status: InvoiceStatus;
      total_amount: string;
      branchId: string | null;
    }> = await m.query(
      `SELECT "id", "invoice_number", "currency", "status", "total_amount", "branchId"
         FROM "invoices"
        WHERE "id" = $1 AND "tenantId" = $2 AND "deleted_at" IS NULL
        ${lock ? 'FOR UPDATE' : ''}`,
      [invoiceId, tenantId],
    );
    if (!invoice) return none('NO_INVOICE');
    if (!branchAllowed(scope, invoice.branchId)) {
      throw new AppError(ErrorCode.NOT_FOUND, { message: 'Payment not found' });
    }
    if (
      invoice.status === InvoiceStatus.DRAFT ||
      invoice.status === InvoiceStatus.VOID
    ) {
      return none('NOT_ISSUED');
    }

    const paymentRows: Array<{
      id: string;
      amount: string;
      refunded_amount: string;
      status: PaymentStatus;
      currency: string;
      gateway: string | null;
      payment_method: string | null;
      holding: string;
    }> = await m.query(
      `SELECT p."id", p."amount", p."refunded_amount", p."status", p."currency",
              p."gateway", p."payment_method",
              COALESCE((SELECT SUM(r."amount") FROM "refunds" r
                         WHERE r."paymentId" = p."id"
                           AND r."status" IN (${HOLDING_SQL})), 0) AS holding
         ${paymentsFrom}
        ORDER BY (p."id" = $3) DESC, p."paid_at" DESC NULLS LAST, p."id"`,
      [tenantId, invoiceId, paymentId],
    );
    const payments = paymentRows
      .filter(
        (p) =>
          p.currency.trim().toUpperCase() ===
          invoice.currency.trim().toUpperCase(),
      )
      .map((p): SourcePayment => {
        const amountCents = toCents(p.amount);
        // The larger of the refund rows and the payment's own mirror: never
        // offer money either of them says is gone.
        const holdingCents =
          p.status === PaymentStatus.REFUNDED
            ? amountCents
            : Math.max(toCents(p.holding), toCents(p.refunded_amount));
        return {
          id: p.id,
          gateway: p.gateway,
          method:
            p.gateway === COUNTER_PAYMENT_GATEWAY
              ? (p.payment_method ?? 'cash')
              : (p.gateway ?? 'online'),
          amountCents,
          holdingCents,
          availableCents: Math.max(amountCents - holdingCents, 0),
        };
      });

    const itemRows: Array<{
      id: string;
      description: string;
      quantity: number;
      unit_price: string;
      original_unit_price: string | null;
      total_price: string;
      refunded: string;
    }> = await m.query(
      `SELECT ii."id", ii."description", ii."quantity", ii."unit_price",
              ii."original_unit_price", ii."total_price",
              COALESCE((SELECT SUM(ri."amount") FROM "refund_items" ri
                          JOIN "refunds" r ON r."id" = ri."refundId"
                         WHERE ri."invoiceItemId" = ii."id" AND ri."tenantId" = $2
                           AND r."status" IN (${HOLDING_SQL})), 0) AS refunded
         FROM "invoice_items" ii
        WHERE ii."invoiceId" = $1 AND ii."tenantId" = $2
        ORDER BY ii."description", ii."id"`,
      [invoiceId, tenantId],
    );
    const totalCents = toCents(invoice.total_amount);
    const net = lineNetCents(
      itemRows.map((i) => toCents(i.total_price)),
      totalCents,
    );
    const lines = itemRows.map((i, index): LoadedLine => {
      const refundedCents = toCents(i.refunded);
      return {
        id: i.id,
        description: i.description,
        quantity: Number(i.quantity),
        unitPrice: Number(i.unit_price),
        originalUnitPrice:
          i.original_unit_price === null ? null : Number(i.original_unit_price),
        totalPrice: Number(i.total_price),
        netCents: net[index],
        refundedCents,
        remainingCents: Math.max(net[index] - refundedCents, 0),
      };
    });

    return {
      invoice: {
        id: invoice.id,
        number: invoice.invoice_number,
        currency: invoice.currency,
        status: invoice.status,
        totalCents,
      },
      unavailable:
        lines.length === 0 || totalCents <= 0 ? 'NO_SERVICE_LINES' : null,
      payments,
      lines,
    };
  }

  /**
   * The invoice read model. A hand-made invoice froze no names at issue, so its
   * patient is read from the customer it is billed to (shown only, never stored).
   */
  private async invoiceView(
    m: EntityManager,
    tenantId: string,
    invoiceId: string,
  ): Promise<InvoiceView> {
    const view = await loadInvoiceView(m, tenantId, invoiceId);
    if (view.patient.name || !view.customerId) return view;
    const [customer]: Array<{ full_name: string | null }> = await m.query(
      `SELECT "full_name" FROM "customers" WHERE "id" = $1 AND "tenantId" = $2`,
      [view.customerId, tenantId],
    );
    return { ...view, patient: { name: customer?.full_name ?? null } };
  }

  private async history(
    m: EntityManager,
    tenantId: string,
    invoiceId: string,
  ): Promise<InvoiceRefundHistoryEntry[]> {
    const rows: Array<{
      id: string;
      amount: string;
      status: string;
      reason: string | null;
      created_at: Date;
      completed_at: Date | null;
      services: string[] | null;
    }> = await m.query(
      `SELECT r."id", r."amount", r."status", r."reason", r."created_at", r."completed_at",
              (SELECT array_agg(ii."description" ORDER BY ii."description")
                 FROM "refund_items" ri
                 JOIN "invoice_items" ii ON ii."id" = ri."invoiceItemId"
                WHERE ri."refundId" = r."id") AS services
         FROM "refunds" r
         JOIN "payments" p ON p."id" = r."paymentId"
        WHERE p."invoiceId" = $1 AND r."tenantId" = $2
        ORDER BY r."created_at" DESC, r."id"`,
      [invoiceId, tenantId],
    );
    return rows.map((r) => ({
      id: r.id,
      amount: Number(r.amount),
      status: r.status,
      reason: r.reason,
      createdAt: r.created_at,
      completedAt: r.completed_at,
      services: r.services ?? [],
    }));
  }

  /** The stored outcome of this request's refunds (also what a replay returns). */
  private async result(
    tenantId: string,
    persisted: {
      invoice: LoadedInvoice;
      refundIds: string[];
      replay: boolean;
    },
  ): Promise<InvoiceRefundResult> {
    const rows: Array<{
      id: string;
      paymentId: string;
      amount: string;
      status: string;
      items: Array<{ invoiceItemId: string; amount: number | string }> | null;
    }> = await this.dataSource.query(
      `SELECT r."id", r."paymentId", r."amount", r."status",
              (SELECT json_agg(json_build_object(
                        'invoiceItemId', ri."invoiceItemId", 'amount', ri."amount"))
                 FROM "refund_items" ri WHERE ri."refundId" = r."id") AS items
         FROM "refunds" r
        WHERE r."tenantId" = $1 AND r."id" = ANY($2::uuid[])
        ORDER BY r."idempotency_key"`,
      [tenantId, persisted.refundIds],
    );
    const live = rows.filter((r) => r.status !== REFUND_STATUS.FAILED);
    if (live.length === 0) {
      throw new AppError(ErrorCode.UNPROCESSABLE_ENTITY, {
        message: 'Refund was declined by the gateway',
      });
    }
    const status =
      live.length < rows.length
        ? 'PARTIAL'
        : live.some((r) => r.status === REFUND_STATUS.PENDING)
          ? 'PENDING'
          : 'SUCCEEDED';
    return {
      invoiceId: persisted.invoice.id,
      invoiceNumber: persisted.invoice.number,
      currency: persisted.invoice.currency,
      amount: fromCents(live.reduce((s, r) => s + toCents(r.amount), 0)),
      status,
      refunds: rows.map((r) => ({
        id: r.id,
        paymentId: r.paymentId,
        amount: Number(r.amount),
        status: r.status,
        items: (r.items ?? []).map((i) => ({
          invoiceItemId: i.invoiceItemId,
          amount: Number(i.amount),
        })),
      })),
      replay: persisted.replay,
    };
  }
}

const sha256 = (value: string): string =>
  createHash('sha256').update(value).digest('hex');

/** A branch-restricted caller sees only their branches; branchless rows are tenant-wide only. */
const branchAllowed = (scope: BranchScope, branchId: string | null): boolean =>
  scope.branchIds === null ||
  (!!branchId && scope.branchIds.includes(branchId));
