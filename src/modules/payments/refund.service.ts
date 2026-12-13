import { resolveRefundAccount } from './refund-payout-account';
import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, EntityManager, FindOptionsWhere, Repository } from 'typeorm';

import { Refund } from '../../entities/Payments/Refund';
import { Payment } from '../../entities/Payments/Payment';
import { Tenant } from '../../entities/SaaS-Core/Tenant';
import { Invoice } from '../../entities/Payments/Invoice';
import { User } from '../../entities/Auth&RBAC/User';
import { PaymentStatus } from '../../entities/enums';
import { AppError, ErrorCode } from '../../common/errors';

import { PaymentGatewayFactory } from './providers/payment-gateway.factory';
import type { GatewayRefundResult } from './providers/payment-gateway.provider.interface';
import { TransactionService } from './transaction.service';
import { RefundCompletionService, RefundCompletion } from './refund-completion.service';
import { CreateRefundDto } from './dto/create-refund.dto';
import { QueryRefundsDto } from './dto/query-refunds.dto';
import type { BranchScope } from '../../core/branch-scope/branch-scope.service';
import { assertPaymentInScope, scopeViaPayment } from './payment-branch-scope';
import {
  COUNTER_PAYMENT_GATEWAY,
  PAYMENT_PURPOSE,
  REFUND_STATUS,
  TRANSACTION_TYPE,
} from './payments.constants';
import { toCents, fromCents } from '../../common/utils/money.util';

const PG_UNIQUE_VIOLATION = '23505';

/**
 * A gateway's answer, as one of four outcomes. Providers that predate the
 * `status` field answer only `success`: true is a completed refund and false a
 * definitive decline, exactly as before.
 */
export function refundOutcomeOf(
  result: GatewayRefundResult,
): 'succeeded' | 'failed' | 'pending' | 'unknown' {
  if (result.status) return result.status;
  return result.success ? 'succeeded' : 'failed';
}

/** The answer for a refund no gateway takes part in: done. */
const NO_GATEWAY_RESULT: GatewayRefundResult = {
  success: true,
  status: 'succeeded',
};

export interface SettledIntent {
  refund: Refund;
  completion?: RefundCompletion;
}

/** A persisted PENDING refund, ready for its gateway call and completion. */
export interface RefundIntent {
  refundId: string;
  paymentId: string;
  gatewayPaymentId?: string;
  gateway?: string;
  currency: string;
  amountC: number;
}

/**
 * Refunds — full or partial, always against an existing payment.
 *
 * Phase-1 fixes applied:
 *  - C1: idempotent via `idempotency_key` (UNIQUE per tenant) — a replay returns
 *    the existing refund, never a second gateway refund.
 *  - C3: the gateway is called OUTSIDE any DB transaction/lock (2-phase) so a slow
 *    gateway can never hold a row lock or a pooled connection.
 *  - M1/M3: the refunded total is summed in SQL (exact `numeric`) and all
 *    balance checks are done in integer cents (no float epsilons).
 *
 * Tenant-scoped via the `tenant` relation throughout.
 */
@Injectable()
export class RefundService {

  constructor(
    @InjectRepository(Refund)
    private readonly refunds: Repository<Refund>,
    @InjectRepository(Payment)
    private readonly payments: Repository<Payment>,
    private readonly dataSource: DataSource,
    private readonly gateways: PaymentGatewayFactory,
    private readonly transactions: TransactionService,
    private readonly completion: RefundCompletionService,
  ) {}

  async create(
    tenantId: string,
    dto: CreateRefundDto,
    userId?: string,
    opts: { platformInitiated?: boolean; scope?: BranchScope } = {},
  ): Promise<Refund> {
    // R15: a branch-restricted caller refunds only their branches' payments.
    // Checked before the replay below so a key cannot reveal another branch's row.
    await assertPaymentInScope(
      this.dataSource,
      tenantId,
      dto.paymentId,
      opts.scope,
    );
    // IDM-04: protection against a double submit / retry after a lost response
    // is the CLIENT's Idempotency key (the staff UI now sends one per dialog).
    // A key DERIVED here from payment + amount was tried and rejected: it cannot
    // tell a double click from two deliberate refunds of the same amount, and
    // would silently turn the second real refund into a replay of the first
    // (a 201 with no money moved). Keyless callers keep the existing cap check.
    // C1: fast-path replay.
    if (dto.idempotencyKey) {
      const existing = await this.findByKey(tenantId, dto.idempotencyKey);
      if (existing) return this.replayOf(existing, dto);
    }

    // ── Phase 1: short tx — lock, validate, persist PENDING intent (NO gateway) ──
    // A payment no gateway took (counter money) has nothing to wait for, so the
    // refund, its ledger row and the account debit are committed by THIS one
    // transaction: all of them, or none.
    let admitted:
      | { replay: Refund }
      | { intent: RefundIntent; settled?: SettledIntent };
    try {
      admitted = await this.dataSource.transaction(async (m) => {
        if (dto.idempotencyKey) {
          // Looked up again under the payment lock: a concurrent copy of this
          // request has committed by now and must get the original back, not
          // "nothing left to refund".
          await this.lockPayment(m, tenantId, dto.paymentId);
          const prior = await m.getRepository(Refund).findOne({
            where: {
              tenant: { id: tenantId },
              idempotency_key: dto.idempotencyKey,
            },
            relations: { payment: true },
          });
          if (prior) return { replay: this.replayOf(prior, dto) };
        }
        const intent = await this.persistIntent(m, tenantId, dto, userId, {
          platformInitiated: opts.platformInitiated,
          scope: opts.scope,
        });
        if (intent.gatewayPaymentId) return { intent };
        const settled = await this.settleIntent(
          m,
          tenantId,
          intent,
          NO_GATEWAY_RESULT,
        );
        return { intent, settled };
      });
    } catch (err) {
      // C1: lost the unique race → another request already created it; return it.
      if (
        dto.idempotencyKey &&
        (err as { code?: string })?.code === PG_UNIQUE_VIOLATION
      ) {
        const existing = await this.findByKey(tenantId, dto.idempotencyKey);
        if (existing) return this.replayOf(existing, dto);
      }
      throw err;
    }
    if ('replay' in admitted) return admitted.replay;

    let outcome: SettledIntent & { result: GatewayRefundResult };
    if (admitted.settled) {
      this.completion.emitAfterCommit(admitted.settled.completion);
      outcome = { ...admitted.settled, result: NO_GATEWAY_RESULT };
    } else {
      outcome = await this.executeIntent(tenantId, admitted.intent, dto.reason);
    }
    const { refund, completion, result } = outcome;

    // The FAILED state is COMMITTED above, so the refusal is raised only now.
    // (It used to be thrown inside the transaction, which rolled the FAILED row
    // and its ledger entry back: a declined refund stayed PENDING for ever,
    // silently holding the balance it had reserved.)
    if (completion?.status === REFUND_STATUS.FAILED) {
      throw new AppError(ErrorCode.UNPROCESSABLE_ENTITY, {
        message: 'Refund was declined by the gateway',
        // Raw gateway decline text — a provider-response detail, not
        // something we've curated as client-safe. Logs only.
        internalContext: {
          reason: completion.failureReason ?? result.failureReason,
          code: result.failureCode,
        },
      });
    }
    return refund;
  }

  /**
   * Phases 2 and 3 for a persisted intent: ask the gateway, then finalise.
   * A decline is committed as FAILED and reported, never thrown, so a caller
   * with several intents can finish them all.
   */
  async executeIntent(
    tenantId: string,
    intent: RefundIntent,
    reason?: string,
  ): Promise<{
    refund: Refund;
    completion?: RefundCompletion;
    result: GatewayRefundResult;
  }> {
    // ── Phase 2: gateway call OUTSIDE any tx/lock (C3) ──
    // Four outcomes, not two. A gateway with asynchronous refunds (Tap) answers
    // 'pending' — accepted, money not yet moved — and a transport error is
    // 'unknown'. Neither is a failure: booking either as FAILED would release the
    // reserved balance while the refund may still complete.
    let result: GatewayRefundResult = NO_GATEWAY_RESULT;
    if (intent.gatewayPaymentId) {
      result = await this.gateways.resolve(intent.gateway).refundPayment({
        tenantId,
        paymentId: intent.paymentId,
        // The PENDING refund row already exists (Phase 1), so its id is the
        // stable per-refund key idempotent gateways need (Tap reference.idempotent).
        refundId: intent.refundId,
        gatewayPaymentId: intent.gatewayPaymentId,
        amount: fromCents(intent.amountC),
        currency: intent.currency,
        reason,
      });
    }

    // ── Phase 3: short tx — finalize refund + payment status from SQL sum ──
    const finished = await this.dataSource.transaction((m) =>
      this.settleIntent(m, tenantId, intent, result),
    );

    this.completion.emitAfterCommit(finished.completion);
    return { ...finished, result };
  }

  /** The events of a completion this service's caller has committed. */
  announce(settled: SettledIntent): void {
    this.completion.emitAfterCommit(settled.completion);
  }

  /**
   * Applies the gateway's answer to a persisted intent inside the caller's
   * transaction. The caller emits the completion's events after the commit.
   */
  async settleIntent(
    m: EntityManager,
    tenantId: string,
    intent: RefundIntent,
    result: GatewayRefundResult,
  ): Promise<SettledIntent> {
    const outcome = refundOutcomeOf(result);
    const payment = await m.getRepository(Payment).findOne({
      where: { id: intent.paymentId },
      lock: { mode: 'pessimistic_write' },
    });
    if (!payment) {
      throw new AppError(ErrorCode.NOT_FOUND, { message: 'Payment not found' });
    }
    const refundRepo = m.getRepository(Refund);
    const refund = await refundRepo.findOneByOrFail({ id: intent.refundId });

    // A webhook or the reaper may have finished this refund while the gateway
    // call was in flight (Tap can answer the webhook before the response is
    // handled). Never apply it twice.
    if (refund.status !== REFUND_STATUS.PENDING) return { refund };

    if (outcome === 'succeeded' || outcome === 'failed') {
      const completion = await this.completion.complete(m, {
        tenantId,
        payment,
        refund,
        outcome,
        gatewayRefundId: result.gatewayRefundId,
        failureReason: result.failureReason,
        gatewayTransactionId: intent.gatewayPaymentId,
        raw: result.raw,
      });
      return { refund, completion };
    }

    // pending | unknown: stays PENDING and keeps holding its balance. Persist the
    // provider's refund id (webhook matching, the reaper's verifyRefund) and say
    // what the gateway said in the ledger.
    if (result.gatewayRefundId && !refund.gateway_refund_id) {
      refund.gateway_refund_id = result.gatewayRefundId;
      await refundRepo.save(refund);
    }
    await this.transactions.record(
      tenantId,
      intent.paymentId,
      {
        type: TRANSACTION_TYPE.REFUND,
        amount: fromCents(intent.amountC),
        status: outcome,
        gatewayTransactionId: intent.gatewayPaymentId,
        raw: result.raw,
      },
      m,
    );
    return { refund };
  }

  async list(tenantId: string, query: QueryRefundsDto, scope?: BranchScope) {
    const where: FindOptionsWhere<Refund> = { tenant: { id: tenantId } };
    if (query.paymentId) where.payment = { id: query.paymentId };
    if (query.status) where.status = query.status;

    const [rows, total] = await this.refunds.findAndCount({
      // R15 (spec 018): a branch-restricted caller sees only their branches' refunds.
      where: scopeViaPayment<Refund>(where, scope),
      relations: { payment: true },
      order: { created_at: 'DESC' },
      skip: (query.page - 1) * query.limit,
      take: query.limit,
    });
    return {
      data: rows.map((r) => this.forClient(r)),
      total,
      page: query.page,
      limit: query.limit,
    };
  }

  /**
   * FIN-X7 — the clinic sees which payment a refund belongs to and in what
   * currency, not the payment row itself (gateway ids, metadata, raw failure text).
   */
  private forClient(refund: Refund): Refund {
    const p = refund.payment;
    return {
      ...refund,
      payment: p
        ? ({ id: p.id, currency: p.currency, status: p.status } as Payment)
        : refund.payment,
    };
  }

  /** The controller-facing read; internal callers use the repository directly. */
  async findOneForClient(
    tenantId: string,
    id: string,
    scope?: BranchScope,
  ): Promise<Refund> {
    return this.forClient(await this.findOne(tenantId, id, scope));
  }

  async findOne(
    tenantId: string,
    id: string,
    scope?: BranchScope,
  ): Promise<Refund> {
    const refund = await this.refunds.findOne({
      where: scopeViaPayment<Refund>({ id, tenant: { id: tenantId } }, scope),
      relations: { payment: true },
    });
    if (!refund) {
      throw new AppError(ErrorCode.NOT_FOUND, { message: 'Refund not found' });
    }
    return refund;
  }

  // ──────────────────────────── Private helpers ──────────────────────────── //

  /**
   * Phase 1 body: lock the payment, validate the balance, insert a PENDING
   * refund. The ONE admission rule, also used by the invoice refund, which
   * passes `link` to record the invoice the refund belongs to.
   */
  async persistIntent(
    m: EntityManager,
    tenantId: string,
    dto: CreateRefundDto,
    userId?: string,
    opts: {
      platformInitiated?: boolean;
      link?: { invoiceId: string; requestHash: string };
      scope?: BranchScope;
    } = {},
  ): Promise<RefundIntent> {
    const { platformInitiated = false, link, scope } = opts;
    const payment = await m.getRepository(Payment).findOne({
      where: { id: dto.paymentId, tenant: { id: tenantId } },
      // CR-47: lock the payment row only, not the joined tenant row.
      lock: { mode: 'pessimistic_write', tables: ['payments'] },
    });
    if (!payment) {
      throw new AppError(ErrorCode.NOT_FOUND, { message: 'Payment not found' });
    }
    // FIN-001: add-on and billing-upgrade payments are PLATFORM revenue (settled
    // to the platform's own account, not the clinic's). A clinic must not refund
    // them from this tenant-facing route. Platform-initiated callers (never the
    // clinic controller) opt in with `platformInitiated`.
    if (
      !platformInitiated &&
      (payment.purpose === PAYMENT_PURPOSE.ADDON ||
        payment.purpose === PAYMENT_PURPOSE.BILLING_UPGRADE)
    ) {
      throw AppError.forbidden(
        ErrorCode.FORBIDDEN,
        'Platform purchases cannot be refunded from the clinic account',
      );
    }
    if (
      payment.status !== PaymentStatus.PAID &&
      payment.status !== PaymentStatus.PARTIALLY_REFUNDED
    ) {
      throw new AppError(ErrorCode.UNPROCESSABLE_ENTITY, {
        message: `Only paid payments can be refunded (status: ${payment.status})`,
      });
    }

    const admittedC = await this.sumAdmittedCents(m, payment.id);
    const remainingC = toCents(payment.amount) - admittedC;
    const amountC = dto.amount != null ? toCents(dto.amount) : remainingC;

    if (amountC <= 0 || amountC > remainingC) {
      throw new AppError(ErrorCode.UNPROCESSABLE_ENTITY, {
        message: 'Refund amount exceeds the remaining refundable balance',
        publicContext: { remaining: fromCents(remainingC), requested: fromCents(amountC) },
      });
    }

    // Spec 018 (T061): counter money is paid back out of an account the caller
    // MUST name. Online money returns from gateway clearing, which nobody picks.
    let treasuryAccountId: string | null = null;
    if (payment.gateway === COUNTER_PAYMENT_GATEWAY) {
      if (!dto.treasuryAccountId) {
        throw new AppError(ErrorCode.UNPROCESSABLE_ENTITY, {
          message: 'Choose the account to pay the refund from',
          publicContext: {
            field: 'treasuryAccountId',
            reason: 'REFUND_ACCOUNT_REQUIRED',
          },
        });
      }
      // No gateway protects this money from a repeated request; the key does.
      if (!dto.idempotencyKey) {
        throw new AppError(ErrorCode.BAD_REQUEST, {
          message: 'An idempotency key is required for this refund',
        });
      }
      treasuryAccountId = (
        await resolveRefundAccount(
          m,
          tenantId,
          dto.treasuryAccountId,
          payment.currency,
          scope,
        )
      ).id;
    } else if (dto.treasuryAccountId) {
      throw new AppError(ErrorCode.UNPROCESSABLE_ENTITY, {
        message:
          'Online payments refund from gateway clearing; no account can be chosen',
      });
    }

    const refund = await m.getRepository(Refund).save(
      m.getRepository(Refund).create({
        tenant: { id: tenantId } as Tenant,
        payment: { id: payment.id } as Payment,
        amount: fromCents(amountC),
        reason: dto.reason,
        status: REFUND_STATUS.PENDING,
        treasury_account_id: treasuryAccountId,
        idempotency_key: dto.idempotencyKey,
        processed_by: userId ? ({ id: userId } as User) : undefined,
        ...(link
          ? {
              invoice: { id: link.invoiceId } as Invoice,
              request_hash: link.requestHash,
            }
          : {}),
      }),
    );

    return {
      refundId: refund.id,
      paymentId: payment.id,
      gatewayPaymentId: payment.gateway_payment_id,
      gateway: payment.gateway,
      currency: payment.currency,
      amountC,
    };
  }

  /**
   * FND-026 / AD-01 — the ADMISSION sum: `PENDING` **and** `SUCCEEDED`, in
   * integer cents. Used only to decide whether a NEW refund fits the
   * remaining balance (`persistIntent`). A concurrent refund that already
   * reserved money by going PENDING must count against the balance even
   * before its own gateway call resolves — otherwise two concurrent refunds
   * can each see "nothing admitted yet" and both be let through. `FAILED` is
   * excluded: a failed refund releases the capacity it had reserved.
   */
  private async sumAdmittedCents(
    m: EntityManager,
    paymentId: string,
  ): Promise<number> {
    const row = await m
      .createQueryBuilder(Refund, 'r')
      .innerJoin('r.payment', 'p')
      .select('COALESCE(SUM(r.amount), 0)', 'sum')
      .where('p.id = :pid', { pid: paymentId })
      .andWhere('r.status IN (:...statuses)', {
        statuses: [REFUND_STATUS.PENDING, REFUND_STATUS.SUCCEEDED],
      })
      .getRawOne<{ sum: string }>();
    return toCents(row?.sum ?? 0);
  }

  /**
   * A key that already recorded a refund returns it — unless this request asks
   * for something else, which would look successful while moving nothing.
   */
  private replayOf(existing: Refund, dto: CreateRefundDto): Refund {
    const differs =
      (!!existing.payment && existing.payment.id !== dto.paymentId) ||
      (dto.amount != null &&
        existing.amount != null &&
        toCents(existing.amount) !== toCents(dto.amount)) ||
      (!!dto.treasuryAccountId &&
        existing.treasury_account_id !== undefined &&
        existing.treasury_account_id !== dto.treasuryAccountId);
    if (differs) throw new AppError(ErrorCode.KEY_REUSED);
    return existing;
  }

  private async lockPayment(
    m: EntityManager,
    tenantId: string,
    paymentId: string,
  ): Promise<void> {
    await m.getRepository(Payment).findOne({
      where: { id: paymentId, tenant: { id: tenantId } },
      lock: { mode: 'pessimistic_write', tables: ['payments'] },
    });
  }

  private findByKey(tenantId: string, key: string): Promise<Refund | null> {
    return this.refunds.findOne({
      where: { tenant: { id: tenantId }, idempotency_key: key },
      relations: { payment: true },
    });
  }
}
