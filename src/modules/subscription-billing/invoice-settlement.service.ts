import { toCents } from '../../common/utils/money.util';
import { Injectable, Logger, Optional } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, EntityManager, Repository } from 'typeorm';

import { Subscription } from '../../entities/SaaS-Core/Subscription';
import { SubscriptionInvoice } from '../../entities/SaaS-Core/SubscriptionInvoice';
import { SubscriptionPlan } from '../../entities/SaaS-Core/SubscriptionPlan';
import { Tenant } from '../../entities/SaaS-Core/Tenant';
import {
  InvoiceStatus,
  SubscriptionInvoiceKind,
  SubscriptionStatus,
} from '../../entities/enums';
import { EmailService } from '../email/email.service';
import { RECONCILIATION_KIND } from '../payments/payments.constants';
import {
  RaiseExceptionInput,
  ReconciliationExceptionService,
} from '../payments/reconciliation/reconciliation-exception.service';
import {
  PLATFORM_ADMIN_AUDIT_ACTION,
  PlatformAdminAuditService,
} from '../platform/platform-admin-audit.service';
import {
  SubscriptionActivatedEvent,
  SubscriptionPlanChangedEvent,
  SubscriptionReactivatedEvent,
} from '../../events/subscription.events';

import { AccessControlService } from './access-control.service';
import { PaymentMethodService } from './payment-method.service';
import { PlanFitService } from './plan-fit.service';
import { PLAN_FIT_HELD_REASON, paymentApplies } from './held-payment';
import { TenantTrialService } from './tenant-trial.service';
import {
  LEDGER_REASON,
  TenantEntitlementLedgerService,
  type LedgerMetric,
} from './tenant-entitlement-ledger.service';
import { computeNextPeriodEnd } from './subscription-period.util';
import {
  UPGRADE_QUOTE_STALE_REASON,
  creditedQuoteIsCurrent,
  isCreditedCycleChangeInvoice,
  isProratedUpgradeInvoice,
  proratedQuoteIsCurrent,
} from './upgrade-proration';
import type { SavedPaymentMethodInfo } from './payment/payment-provider.interface';

/** Statuses an invoice can still be paid from — the same set `payInvoice` may claim. */
const PAYABLE_STATUSES: readonly InvoiceStatus[] = [
  InvoiceStatus.OPEN,
  InvoiceStatus.DRAFT,
  InvoiceStatus.UNCOLLECTIBLE,
];

export interface SettleEvidence {
  /** Which door the proof of payment came through (audit only). */
  source: 'charge' | 'checkout_verify' | 'webhook' | 'reconciliation';
  /** Gateway that took the money (`tap`, `stub`, …). */
  provider: string;
  /** The gateway's charge id. */
  reference: string;
  /** Dedupe key of the webhook delivery, when that is the door. */
  webhookEventId?: string | null;
  /** Captured amount in the domain's cents (×100) — checked against the invoice. */
  capturedMinorUnits?: number;
  capturedCurrency?: string;
  /**
   * TRUE for a real money gateway: the captured amount AND currency must then be
   * reported and match the invoice — a missing figure is itself a mismatch (fail
   * closed), never a reason to skip the check.
   */
  amountRequired?: boolean;
  /** The card this payment saved (hosted checkout with save-card). */
  savedPaymentMethod?: SavedPaymentMethodInfo;
  /** The saved card that was CHARGED (merchant-initiated renewal). */
  paymentMethodId?: string;
}

export type SettleOutcome =
  /** Invoice is PAID now and the subscription lifecycle was applied (or the invoice is legacy: nothing to apply). */
  | 'settled'
  /** Invoice is PAID now (money moved) but the subscription could not take it — operator decides. */
  | 'settled_unapplied'
  /** Already PAID, or this exact webhook delivery was seen: nothing to do. */
  | 'already_paid'
  /** NOT booked: invoice missing/void/refunded, or the captured amount/currency does not match. */
  | 'rejected';

export interface SettleResult {
  outcome: SettleOutcome;
  /** Why it was rejected / not applied. For logs and audit — never shown to a user. */
  reason?: string;
  invoice: SubscriptionInvoice | null;
}

/** What the transaction decided, handed to the after-commit step. */
interface Applied {
  kind: string | null;
  tenantId: string;
  subscriptionId: string;
  planId: string;
  /** The subscription row changed (access cache must be dropped). */
  changed: boolean;
}

/** What `applyHeldInvoice` did. */
export type ApplyHeldOutcome =
  /** The held payment is applied now. */
  | 'applied'
  /** Usage still does not fit the plan: it stays held. */
  | 'misfit'
  /** No held payment (any more) that can be applied. */
  | 'not_held';

/**
 * THE one place a subscription invoice becomes PAID (Tap migration, plan §5.2).
 *
 * Before this existed three code paths each marked an invoice PAID by hand —
 * `BillingService.payInvoice`, the webhook, and the reconciliation sweep — and
 * only `RenewalService` ever advanced the SUBSCRIPTION. A webhook- or
 * reconcile-settled invoice therefore left the clinic's subscription exactly as
 * it was. Now every door calls this, and the invoice + the subscription move in
 * ONE transaction.
 *
 * What settling does, by what the invoice BUYS (`invoice.kind`):
 *   INITIAL / REACTIVATION  PENDING_PAYMENT (or a lapsed one) -> ACTIVE, period counted from the payment
 *   UPGRADE (prorated)      mid-period, ACTIVE -> plan switches to the one paid for, period UNCHANGED (renewal date kept)
 *   UPGRADE (otherwise)     plan switches to the one paid for, ACTIVE, fresh period from the payment
 *   RENEWAL                 the next period, plan = what the invoice billed, scheduled downgrade applied
 *   NULL (legacy)           only marks the invoice PAID, as it always did
 *
 * Idempotent and safe under replay: the invoice row is locked, an invoice that
 * is already PAID is returned untouched, and the same webhook delivery is
 * recognised by its dedupe key. A captured payment that CANNOT be applied
 * (invoice void/refunded, subscription cancelled/suspended, a renewal invoice
 * for a period the subscription has moved past) is still recorded and raises an
 * ALERT — money moved, and silently dropping or silently re-activating would
 * both be wrong.
 *
 * A payment that would make a plan active (INITIAL / REACTIVATION / UPGRADE) is
 * applied only if the clinic's usage fits that plan AT THIS MOMENT. If it does
 * not, the payment is booked and HELD (`held_at`): nothing changes until
 * `applyHeldInvoice` finds that it fits. No money moves automatically.
 *
 * Lock order: invoice, then subscription, then (for the fit) the tenant. The
 * first two are locked WITHOUT joins (a `FOR UPDATE` over an outer-joined
 * relation fails on Postgres); relations are loaded in a second, unlocked read.
 */
@Injectable()
export class InvoiceSettlementService {
  private readonly logger = new Logger('InvoiceSettlementService');

  constructor(
    @InjectRepository(Tenant)
    private readonly tenants: Repository<Tenant>,
    @InjectRepository(SubscriptionPlan)
    private readonly plans: Repository<SubscriptionPlan>,
    private readonly dataSource: DataSource,
    private readonly methods: PaymentMethodService,
    private readonly access: AccessControlService,
    private readonly emitter: EventEmitter2,
    private readonly audit: PlatformAdminAuditService,
    private readonly email: EmailService,
    // FIN-S2: optional so a unit that does not care need not supply it; recording
    // a discrepancy is bookkeeping and never a reason for a settle to fail.
    @Optional()
    private readonly exceptions?: ReconciliationExceptionService,
    // SUB-04/SUB-13: activation closes the clinic's running free trial and grants the
    // capacity its trial overage paid for. Optional like the above: a unit that
    // builds this by hand and does not care about either simply omits them.
    @Optional() private readonly tenantTrial?: TenantTrialService,
    @Optional() private readonly ledger?: TenantEntitlementLedgerService,
    // The activation gate. Optional only for hand-built units that never reach
    // it: a settlement that needs it refuses to run without it.
    @Optional() private readonly planFit?: PlanFitService,
  ) {}

  async settleInvoicePaid(
    invoiceId: string,
    evidence: SettleEvidence,
  ): Promise<SettleResult> {
    // Captured money that was NOT booked as it arrived. Collected inside the
    // transaction, written after it (the queue uses its own connection).
    const flags: RaiseExceptionInput[] = [];
    const { result, applied } = await this.dataSource.transaction((manager) =>
      this.settleInTransaction(manager, invoiceId, evidence, flags),
    );

    // A held payment is not a discrepancy: the clinic resolves it itself.
    if (
      result.outcome === 'settled_unapplied' &&
      result.reason !== PLAN_FIT_HELD_REASON &&
      result.invoice
    ) {
      flags.push(
        this.flag(
          result.invoice,
          evidence,
          RECONCILIATION_KIND.STATUS_MISMATCH,
          {
            reason: result.reason ?? 'unapplied',
            note: 'Invoice marked PAID but the subscription could not take the payment',
          },
        ),
      );
    }
    for (const f of flags) await this.exceptions?.raiseQuietly(f);

    if (
      result.outcome === 'settled' ||
      result.outcome === 'settled_unapplied'
    ) {
      await this.afterCommit(result, applied, evidence);
    }
    return result;
  }

  /**
   * Applies a HELD payment once the clinic fits the plan it paid for: the same
   * locks and the same lifecycle as a settlement, with the period counted from
   * now. Applies at most once. `tenantId` is the caller's own clinic.
   */
  async applyHeldInvoice(
    tenantId: string,
    invoiceId: string,
  ): Promise<ApplyHeldOutcome> {
    const done = await this.dataSource.transaction(async (manager) => {
      const repo = manager.getRepository(SubscriptionInvoice);
      const inv = await repo.findOne({
        where: { id: invoiceId, tenant_id: tenantId },
        lock: { mode: 'pessimistic_write' },
      });
      if (
        !inv ||
        inv.status !== InvoiceStatus.PAID ||
        !inv.held_at ||
        inv.refund_requested_at
      ) {
        return { outcome: 'not_held' as const };
      }
      const lifecycle = await this.applyLifecycle(manager, inv, new Date());
      if (lifecycle.unappliedReason === PLAN_FIT_HELD_REASON) {
        return { outcome: 'misfit' as const };
      }
      if (lifecycle.unappliedReason === UPGRADE_QUOTE_STALE_REASON) {
        // The period this prorated payment was priced for is over: it can never
        // be applied. Release the hold (it would block the clinic's plan changes
        // for good) and leave the money for a refund, flagged for an operator.
        inv.held_at = null;
        await repo.save(inv);
        this.logger.error(
          `ALERT: held prorated upgrade ${inv.id} (tenant ${inv.tenant_id}) is stale — its period moved on; refund it`,
        );
        return { outcome: 'not_held' as const };
      }
      if (lifecycle.unappliedReason || !lifecycle.applied) {
        return { outcome: 'not_held' as const };
      }
      inv.held_at = null;
      const invoice = await repo.save(inv);
      return {
        outcome: 'applied' as const,
        applied: lifecycle.applied,
        invoice,
      };
    });
    if (done.outcome !== 'applied') return done.outcome;

    // The receipt went out when the money was taken.
    try {
      this.access.invalidate(tenantId);
      this.emitDomainEvent(done.applied, done.invoice);
      await this.audit.record({
        action: PLATFORM_ADMIN_AUDIT_ACTION.SUBSCRIPTION_HELD_PAYMENT_APPLIED,
        userId: undefined,
        entityType: 'subscription_invoice',
        entityId: done.invoice.id,
        tenantId,
        after: { kind: done.invoice.kind ?? null },
      });
    } catch (err) {
      this.logger.warn(
        `post-apply effects failed for invoice ${invoiceId}: ${(err as Error)?.message}`,
      );
    }
    return 'applied';
  }

  // ───────────────────────────── transaction ───────────────────────────── //

  private async settleInTransaction(
    manager: EntityManager,
    invoiceId: string,
    evidence: SettleEvidence,
    flags: RaiseExceptionInput[],
  ): Promise<{ result: SettleResult; applied: Applied | null }> {
    const invRepo = manager.getRepository(SubscriptionInvoice);
    const inv = await invRepo.findOne({
      where: { id: invoiceId },
      lock: { mode: 'pessimistic_write' },
    });
    if (!inv) {
      return {
        result: {
          outcome: 'rejected',
          reason: 'invoice_not_found',
          invoice: null,
        },
        applied: null,
      };
    }

    // The same webhook delivery again — recognised by its dedupe key.
    if (
      evidence.webhookEventId &&
      inv.webhook_event_id === evidence.webhookEventId
    ) {
      return {
        result: { outcome: 'already_paid', invoice: inv },
        applied: null,
      };
    }

    if (inv.status === InvoiceStatus.PAID) {
      if (
        inv.provider_reference &&
        inv.provider_reference !== evidence.reference
      ) {
        // A SECOND charge captured for an already-paid invoice. Nothing is
        // refunded automatically (no auto money movement): a human decides.
        this.logger.error(
          `ALERT: duplicate capture — invoice ${inv.id} is already PAID by ${inv.provider_reference} but ${evidence.provider} charge ${evidence.reference} was also captured; refund the duplicate`,
        );
        flags.push(
          this.flag(inv, evidence, RECONCILIATION_KIND.DUPLICATE_CAPTURE, {
            firstChargeId: inv.provider_reference,
          }),
        );
      }
      await this.rememberDelivery(invRepo, inv, evidence);
      return {
        result: { outcome: 'already_paid', invoice: inv },
        applied: null,
      };
    }

    if (!PAYABLE_STATUSES.includes(inv.status)) {
      this.logger.error(
        `ALERT: ${evidence.provider} charge ${evidence.reference} was captured for invoice ${inv.id} which is ${inv.status} — not booked; refund it`,
      );
      flags.push(
        this.flag(inv, evidence, RECONCILIATION_KIND.STATUS_MISMATCH, {
          reason: `invoice_${inv.status.toLowerCase()}`,
          note: 'Charge captured for an invoice that can no longer be paid',
        }),
      );
      await this.rememberDelivery(invRepo, inv, evidence);
      return {
        result: {
          outcome: 'rejected',
          reason: `invoice_${inv.status.toLowerCase()}`,
          invoice: inv,
        },
        applied: null,
      };
    }

    const mismatch = this.amountMismatch(inv, evidence);
    if (mismatch) {
      this.logger.error(
        `ALERT: invoice ${inv.id}: ${evidence.provider} captured ${mismatch} — NOT booked, left for manual review`,
      );
      flags.push(
        this.flag(inv, evidence, RECONCILIATION_KIND.AMOUNT_MISMATCH, {
          mismatch,
          expectedAmount: inv.amount,
          expectedCurrency: inv.currency,
          capturedMinorUnits: evidence.capturedMinorUnits ?? null,
          capturedCurrency: evidence.capturedCurrency ?? null,
        }),
      );
      return {
        result: {
          outcome: 'rejected',
          reason: 'amount_mismatch',
          invoice: inv,
        },
        applied: null,
      };
    }

    const now = new Date();
    inv.status = InvoiceStatus.PAID;
    inv.paid_at = now;
    inv.provider_reference = evidence.reference;
    inv.provider = evidence.provider;
    inv.failure_reason = null;
    inv.failure_class = null;
    inv.charge_started_at = null;
    inv.checkout_started_at = null;
    inv.next_retry_at = null;
    if (evidence.webhookEventId) inv.webhook_event_id = evidence.webhookEventId;
    if (evidence.paymentMethodId)
      inv.payment_method_id = evidence.paymentMethodId;

    const lifecycle = await this.applyLifecycle(manager, inv, now);
    if (lifecycle.unappliedReason === PLAN_FIT_HELD_REASON) inv.held_at = now;

    if (evidence.savedPaymentMethod) {
      const method = await this.methods.upsertDefault(
        manager,
        inv.tenant_id,
        evidence.savedPaymentMethod,
        inv.id,
      );
      if (method) inv.payment_method_id = method.id;
    }

    const persisted = await invRepo.save(inv);
    return {
      result: {
        outcome: lifecycle.unappliedReason ? 'settled_unapplied' : 'settled',
        reason: lifecycle.unappliedReason,
        invoice: persisted,
      },
      applied: lifecycle.applied,
    };
  }

  /**
   * One queue row per captured charge that was not booked normally (FIN-S2). Keyed
   * by the provider's charge id, so every door that sees the same charge — the
   * webhook, its retry, the 10-minute sweep — lands on the same row.
   */
  private flag(
    inv: SubscriptionInvoice,
    evidence: SettleEvidence,
    kind: RaiseExceptionInput['kind'],
    facts: Record<string, unknown>,
  ): RaiseExceptionInput {
    return {
      kind,
      provider: evidence.provider,
      objectId: evidence.reference,
      tenantId: inv.tenant_id,
      details: {
        subscriptionInvoiceId: inv.id,
        invoiceStatus: inv.status,
        invoiceKind: inv.kind ?? null,
        source: evidence.source,
        ...facts,
      },
    };
  }

  /** Remembers the webhook delivery on a terminal invoice so a replay short-circuits cheaply. */
  private async rememberDelivery(
    repo: Repository<SubscriptionInvoice>,
    inv: SubscriptionInvoice,
    evidence: SettleEvidence,
  ): Promise<void> {
    if (
      !evidence.webhookEventId ||
      inv.webhook_event_id === evidence.webhookEventId
    ) {
      return;
    }
    inv.webhook_event_id = evidence.webhookEventId;
    await repo.save(inv);
  }

  /** Describes a mismatch (for the log) or returns null when the capture matches the invoice. */
  private amountMismatch(
    inv: SubscriptionInvoice,
    evidence: SettleEvidence,
  ): string | null {
    if (evidence.amountRequired) {
      if (evidence.capturedMinorUnits == null)
        return 'no captured amount reported';
      if (!evidence.capturedCurrency) return 'no captured currency reported';
    }
    if (evidence.capturedMinorUnits != null) {
      const expected = toCents(inv.amount);
      if (evidence.capturedMinorUnits !== expected) {
        return `${evidence.capturedMinorUnits} minor units, expected ${expected}`;
      }
    }
    if (
      evidence.capturedCurrency &&
      evidence.capturedCurrency.toUpperCase() !== inv.currency.toUpperCase()
    ) {
      return `currency ${evidence.capturedCurrency}, expected ${inv.currency}`;
    }
    return null;
  }

  // ───────────────────────────── lifecycle ───────────────────────────── //

  private async applyLifecycle(
    manager: EntityManager,
    inv: SubscriptionInvoice,
    paidAt: Date,
  ): Promise<{ applied: Applied | null; unappliedReason?: string }> {
    // A legacy invoice (issued before `kind` existed) only ever marked itself PAID.
    if (!inv.kind) return { applied: null };

    const subRepo = manager.getRepository(Subscription);
    const locked = await subRepo.findOne({
      where: { id: inv.subscription_id },
      lock: { mode: 'pessimistic_write' },
    });
    if (!locked)
      return { applied: null, unappliedReason: 'subscription_missing' };

    // Relations in a SECOND, unlocked read — never LEFT JOIN under FOR UPDATE.
    const sub = await subRepo.findOne({
      where: { id: locked.id },
      relations: { plan: true, pending_plan: true },
    });
    if (!sub || !sub.plan) {
      return { applied: null, unappliedReason: 'subscription_missing' };
    }

    const targetId = inv.target_plan_id ?? sub.plan.id;
    const plan =
      targetId === sub.plan.id
        ? sub.plan
        : await manager
            .getRepository(SubscriptionPlan)
            .findOne({ where: { id: targetId } });
    if (!plan) return { applied: null, unappliedReason: 'target_plan_missing' };

    const status = sub.status;
    const unapplied = (reason: string) => ({
      applied: {
        kind: inv.kind ?? null,
        tenantId: inv.tenant_id,
        subscriptionId: sub.id,
        planId: sub.plan.id,
        changed: false,
      },
      unappliedReason: reason,
    });

    switch (inv.kind) {
      case SubscriptionInvoiceKind.INITIAL:
      case SubscriptionInvoiceKind.REACTIVATION: {
        if (!paymentApplies(inv.kind, status)) {
          return unapplied(`subscription_${status.toLowerCase()}`);
        }
        if (!(await this.fitsUnderLock(manager, inv, plan))) {
          return unapplied(PLAN_FIT_HELD_REASON);
        }
        this.startFreshPeriod(sub, plan, paidAt, inv);
        if (inv.kind === SubscriptionInvoiceKind.INITIAL) {
          await this.applyTrialActivation(manager, inv);
        }
        if (inv.kind === SubscriptionInvoiceKind.REACTIVATION) {
          sub.auto_renew = true;
        }
        break;
      }
      case SubscriptionInvoiceKind.UPGRADE: {
        if (!paymentApplies(inv.kind, status)) {
          return unapplied(`subscription_${status.toLowerCase()}`);
        }
        const prorated = isProratedUpgradeInvoice(inv, plan);
        // Monthly -> Yearly: the annual price minus a credit for the unused month.
        const credited = !prorated && isCreditedCycleChangeInvoice(inv, plan);
        // A prorated quote, and a credit, were priced against ONE period. If the
        // subscription has moved on (renewed, lapsed, re-planned, the credited
        // month ran out) the amount no longer means anything: the money is booked
        // and flagged, never applied for free time.
        if (
          (prorated && !proratedQuoteIsCurrent(inv, sub, paidAt)) ||
          (credited && !creditedQuoteIsCurrent(inv, sub, plan, paidAt))
        ) {
          // It bought no period: an empty window, so a refund of it can never
          // be read as the refund of the subscription's current period.
          inv.period_end = inv.period_start;
          return unapplied(UPGRADE_QUOTE_STALE_REASON);
        }
        if (!(await this.fitsUnderLock(manager, inv, plan))) {
          return unapplied(PLAN_FIT_HELD_REASON);
        }
        if (prorated) {
          this.switchPlanKeepingPeriod(sub, plan);
        } else {
          this.startFreshPeriod(sub, plan, paidAt, inv);
        }
        break;
      }
      case SubscriptionInvoiceKind.RENEWAL: {
        const allowed: SubscriptionStatus[] = [
          SubscriptionStatus.ACTIVE,
          SubscriptionStatus.PAST_DUE,
          SubscriptionStatus.GRACE_EXPIRED,
        ];
        if (!allowed.includes(status)) {
          return unapplied(`subscription_${status.toLowerCase()}`);
        }
        // The invoice bills the period that STARTS where the subscription's
        // paid period ends. If the subscription has moved on since, applying it
        // would advance the clinic twice for one payment.
        if (inv.period_start.getTime() !== sub.ends_at.getTime()) {
          return unapplied('renewal_period_stale');
        }
        sub.plan = plan;
        if (sub.pending_plan?.id === plan.id) sub.pending_plan = null;
        sub.status = SubscriptionStatus.ACTIVE;
        // FIN-S5 (decision D-4): if the period this invoice bills is already over
        // by the time it is paid, counting from the old `ends_at` would hand the
        // clinic a period that has expired — it would pay and land straight back
        // in PAST_DUE. Count from the payment instead (the invoice follows).
        if (
          computeNextPeriodEnd(sub.ends_at, plan).getTime() <= paidAt.getTime()
        ) {
          sub.starts_at = paidAt;
          inv.period_start = paidAt;
        } else {
          sub.starts_at = sub.ends_at;
        }
        sub.ends_at = computeNextPeriodEnd(sub.starts_at, plan);
        sub.grace_started_at = null;
        sub.grace_expired_at = null;
        inv.period_end = sub.ends_at;
        break;
      }
      default:
        // An unknown kind from a newer deploy: record the payment, apply nothing.
        return unapplied('unknown_kind');
    }

    await subRepo.save(sub);
    return {
      applied: {
        kind: inv.kind,
        tenantId: inv.tenant_id,
        subscriptionId: sub.id,
        planId: plan.id,
        changed: true,
      },
    };
  }

  /**
   * Whether the clinic fits `plan` right now. The tenant row is locked first
   * (the lock every count cap takes), so nothing can be created between this
   * check and the commit. Everything is read through `manager`.
   */
  private async fitsUnderLock(
    manager: EntityManager,
    inv: SubscriptionInvoice,
    plan: SubscriptionPlan,
  ): Promise<boolean> {
    // Fails closed: a plan is never applied without being checked.
    if (!this.planFit) {
      throw new Error(
        'InvoiceSettlementService: PlanFitService is not provided',
      );
    }
    await manager.query(
      'SELECT "id" FROM "tenants" WHERE "id" = $1 FOR NO KEY UPDATE',
      [inv.tenant_id],
    );
    const exceeded = await this.planFit.exceeded(inv.tenant_id, plan, {
      manager,
      invoiceId: inv.id,
    });
    return exceeded.length === 0;
  }

  /**
   * First activation of a clinic that was on its free trial (SUB-04 / SUB-13),
   * inside the settlement transaction so it lands with the payment or not at all:
   *  1. a still-running trial window is closed — the clinic is now on its plan and
   *     the plan's limits (access rule 3b would otherwise keep the free window
   *     winning over the subscription);
   *  2. the capacity the invoice's overage lines paid for is granted, so the clinic
   *     does not start over its own limit. Metered overage (appointments, messages,
   *     …) was already consumed: it is only paid for, nothing is granted.
   * Idempotent: a replayed settlement finds its grant (keyed in the note) and adds
   * nothing.
   */
  private async applyTrialActivation(
    manager: EntityManager,
    inv: SubscriptionInvoice,
  ): Promise<void> {
    await this.tenantTrial?.closeOnActivation(manager, inv.tenant_id);
    if (!this.ledger) return;

    const lines: Array<{ item_key: string; overage: string }> =
      await manager.query(
        `SELECT item_key, overage FROM "subscription_invoice_lines"
        WHERE "invoice_id" = $1 AND "kind" = 'TRIAL_OVERAGE' AND "item_kind" = 'capacity'`,
        [inv.id],
      );
    for (const line of lines) {
      const amountUnits = Number(line.overage);
      if (!(amountUnits > 0)) continue;
      const note = `trial-overage:${inv.id}:${line.item_key}`;
      const already: unknown[] = await manager.query(
        `SELECT 1 FROM "tenant_entitlement_ledger"
          WHERE "tenantId" = $1 AND "note" = $2 AND "direction" = 'grant' LIMIT 1`,
        [inv.tenant_id, note],
      );
      if (already.length > 0) continue;
      await this.ledger.grant({
        tenantId: inv.tenant_id,
        metric: line.item_key as LedgerMetric,
        kind: 'capacity',
        amountUnits,
        reason: LEDGER_REASON.TRIAL_OVERAGE,
        note,
        manager,
      });
    }
  }

  /**
   * A prorated upgrade: the plan switches NOW, the period stays. `starts_at` and
   * `ends_at` are not touched (the renewal date is preserved), and the invoice
   * keeps the `[quote time, ends_at)` window it was issued for. The next renewal
   * bills `sub.plan` — the new plan — at its full price from that date.
   */
  private switchPlanKeepingPeriod(
    sub: Subscription,
    plan: SubscriptionPlan,
  ): void {
    sub.plan = plan;
    sub.status = SubscriptionStatus.ACTIVE;
    // Any scheduled downgrade is moot once the clinic has just paid for a plan.
    sub.pending_plan = null;
  }

  /** A fresh, full period counted from the payment (trial/lapsed/free -> paid, or an upgrade that cannot be prorated). */
  private startFreshPeriod(
    sub: Subscription,
    plan: SubscriptionPlan,
    paidAt: Date,
    inv: SubscriptionInvoice,
  ): void {
    sub.plan = plan;
    sub.status = SubscriptionStatus.ACTIVE;
    sub.starts_at = paidAt;
    sub.ends_at = computeNextPeriodEnd(paidAt, plan);
    sub.grace_started_at = null;
    sub.grace_expired_at = null;
    // Any scheduled downgrade is moot once the clinic has just paid for a plan.
    sub.pending_plan = null;
    // The invoice covers the period the payment actually started.
    inv.period_start = sub.starts_at;
    inv.period_end = sub.ends_at;
  }

  // ──────────────────────────── after commit ──────────────────────────── //

  /**
   * Cache invalidation, events, audit and the receipt e-mail. Best-effort and
   * OUTSIDE the transaction: the invoice and subscription are already durable,
   * and none of this may roll them back. (The plan's durable outbox for these was
   * deliberately not built — they are informational; see the Phase 3 record.)
   */
  private async afterCommit(
    result: SettleResult,
    applied: Applied | null,
    evidence: SettleEvidence,
  ): Promise<void> {
    const invoice = result.invoice;
    if (!invoice) return;

    try {
      if (applied?.changed) this.access.invalidate(applied.tenantId);

      if (result.reason === PLAN_FIT_HELD_REASON) {
        this.logger.warn(
          `invoice ${invoice.id} (${invoice.kind}) was PAID via ${evidence.provider} and is HELD: the clinic's usage no longer fits the plan`,
        );
        await this.audit.record({
          action: PLATFORM_ADMIN_AUDIT_ACTION.SUBSCRIPTION_PAYMENT_HELD,
          userId: undefined,
          entityType: 'subscription_invoice',
          entityId: invoice.id,
          tenantId: invoice.tenant_id,
          after: { reason: result.reason, source: evidence.source },
        });
        await this.sendReceipt(invoice);
        return;
      }

      if (result.outcome === 'settled_unapplied') {
        this.logger.error(
          `ALERT: invoice ${invoice.id} (${invoice.kind}) was PAID via ${evidence.provider} ${evidence.reference} but could not be applied (${result.reason}) — review / refund`,
        );
        await this.audit.record({
          action: PLATFORM_ADMIN_AUDIT_ACTION.SUBSCRIPTION_PAYMENT_UNAPPLIED,
          userId: undefined,
          entityType: 'subscription_invoice',
          entityId: invoice.id,
          tenantId: invoice.tenant_id,
          after: { reason: result.reason, source: evidence.source },
        });
        return;
      }

      if (applied?.changed) this.emitDomainEvent(applied, invoice);

      await this.audit.record({
        action:
          invoice.kind === SubscriptionInvoiceKind.RENEWAL
            ? PLATFORM_ADMIN_AUDIT_ACTION.SUBSCRIPTION_RENEWAL_SETTLED
            : PLATFORM_ADMIN_AUDIT_ACTION.SUBSCRIPTION_PAYMENT_SETTLED,
        userId: undefined,
        entityType: 'subscription_invoice',
        entityId: invoice.id,
        tenantId: invoice.tenant_id,
        after: {
          kind: invoice.kind ?? 'LEGACY',
          source: evidence.source,
          providerReference: invoice.provider_reference,
        },
      });

      await this.sendReceipt(invoice);
    } catch (err) {
      this.logger.warn(
        `post-settle effects failed for invoice ${invoice.id}: ${(err as Error)?.message}`,
      );
    }
  }

  private emitDomainEvent(
    applied: Applied,
    invoice: SubscriptionInvoice,
  ): void {
    switch (invoice.kind) {
      case SubscriptionInvoiceKind.INITIAL:
        this.emitter.emit(
          SubscriptionActivatedEvent.eventName,
          new SubscriptionActivatedEvent(
            applied.tenantId,
            applied.subscriptionId,
            applied.planId,
          ),
        );
        break;
      case SubscriptionInvoiceKind.REACTIVATION:
        this.emitter.emit(
          SubscriptionReactivatedEvent.eventName,
          new SubscriptionReactivatedEvent(
            applied.tenantId,
            applied.subscriptionId,
          ),
        );
        break;
      case SubscriptionInvoiceKind.UPGRADE:
        this.emitter.emit(
          SubscriptionPlanChangedEvent.eventName,
          new SubscriptionPlanChangedEvent(
            applied.tenantId,
            applied.subscriptionId,
            applied.planId,
          ),
        );
        break;
      default:
        break; // RENEWAL: no domain event today (unchanged)
    }
  }

  private async sendReceipt(invoice: SubscriptionInvoice): Promise<void> {
    const tenant = await this.tenants.findOne({
      where: { id: invoice.tenant_id },
    });
    if (!tenant?.contact_email) return;
    const plan = invoice.target_plan_id
      ? await this.plans.findOne({ where: { id: invoice.target_plan_id } })
      : null;
    this.email.sendInvoice({
      to: tenant.contact_email,
      amount: invoice.amount,
      planName: plan?.name,
      tenantId: tenant.id,
      invoiceNumber: invoice.id,
    });
  }
}
