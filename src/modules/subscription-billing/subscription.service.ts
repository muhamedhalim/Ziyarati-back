import { Injectable, Logger, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { InjectRepository } from '@nestjs/typeorm';
import {
  EntityManager,
  IsNull,
  LessThanOrEqual,
  Not,
  Repository,
} from 'typeorm';
import type { QueryDeepPartialEntity } from 'typeorm/query-builder/QueryPartialEntity';

import { Subscription } from '../../entities/SaaS-Core/Subscription';
import { SubscriptionInvoice } from '../../entities/SaaS-Core/SubscriptionInvoice';
import { SubscriptionPlan } from '../../entities/SaaS-Core/SubscriptionPlan';
import { Tenant } from '../../entities/SaaS-Core/Tenant';
import {
  InvoiceStatus,
  SubscriptionInvoiceKind,
  SubscriptionStatus,
} from '../../entities/enums';
import { AppError, ErrorCode } from '../../common/errors';

import { BillingService } from './billing.service';
import { BillingModeService } from './billing-mode.service';
import { assertPlanFits } from './plan-fit';
import { PlanFitService, type PlanFitReport } from './plan-fit.service';
import { findHeldPayment, type HeldPayment } from './held-payment';
import { isSelfSubscribablePlan } from './plan-visibility';
import { TenantTrialService } from './tenant-trial.service';
import { TrialUsageService, type ActivationQuote } from './trial-usage.service';
import { fromMinor, toMinor } from './activation-quote';
import { insertInvoiceLines } from './invoice-lines';
import {
  ClinicAccessStateView,
  deriveClinicAccessState,
} from './clinic-access-state';
import { managePathsFor } from './plan-fit.resources';
import { computeNextPeriodEnd } from './subscription-period.util';
import {
  UPGRADE_QUOTE_REUSE_MS,
  creditedQuoteIsCurrent,
  isCreditedCycleChangeInvoice,
  isProratedUpgradeInvoice,
  quoteCycleChangeCredit,
  quoteUpgradeProration,
  type CycleChangeCredit,
  type UpgradeProration,
} from './upgrade-proration';
import {
  effectiveSubscriptionStatus,
  endedForGood,
  graceEndsAtOf,
  graceStartOf,
  resolveGraceDays,
} from './subscription-status';
import { AccessControlService } from './access-control.service';
import { CreateSubscriptionDto } from './dto/create-subscription.dto';
import { ChangePlanDto } from './dto/change-plan.dto';
import { CancelSubscriptionDto } from './dto/cancel-subscription.dto';
import { SystemSettingService } from '../platform/system-setting.service';
import { SettingKey } from '../platform/settings.registry';
import {
  SubscriptionActivatedEvent,
  SubscriptionCancelledEvent,
  SubscriptionPlanChangedEvent,
  SubscriptionReactivatedEvent,
  SubscriptionTrialStartedEvent,
} from '../../events/subscription.events';

/**
 * Effective (computed) status. FND-031: previously this bolted on a separate
 * 'EXPIRED' string for "ACTIVE/TRIAL past ends_at" — that WAS the silent-lapse
 * bug (a tenant past its end date became unusable forever, with no grace, no
 * notice, no path back). It now live-derives straight into the real
 * PAST_DUE/GRACE_EXPIRED enum values the state machine defines, so a
 * subscription whose column hasn't been swept yet by the background
 * transition job (`subscriptions.processor.ts`) is still treated exactly as
 * if it had been — never a race between "what the column says" and
 * "what's actually true".
 */
export type EffectiveStatus = SubscriptionStatus;

/**
 * FND-031/T086 — the three access states named in the finding/spec, additive
 * to (never replacing or translating) the underlying `status` enum (LG-10).
 * `pending-payment` (Tap migration D2): a paid subscription whose first payment
 * has not been captured yet — NOT usable, and not a lapse.
 */
export type AccessState =
  | 'active'
  | 'expired-in-grace'
  | 'grace-expired'
  | 'terminal'
  | 'pending-payment';

/** The one invoice a clinic can pay right now, as the billing page needs it. */
export interface OpenInvoiceSummary {
  id: string;
  /** What it buys (`SubscriptionInvoiceKind`), or null for a legacy invoice. */
  kind: string | null;
  amount: string;
  currency: string;
}

export interface SubscriptionView {
  subscription: Subscription;
  effectiveStatus: EffectiveStatus;
  isUsable: boolean;
  /** Additive — FND-031/T086. Never derived by the client from `status` (LG-10: machine values are never translated). */
  accessState: AccessState;
  /** Additive — FND-031/T086. Null unless currently in `expired-in-grace` (PAST_DUE). */
  graceEndsAt: Date | null;
  /** Tap D4 — the plan a scheduled downgrade will switch to at the next renewal. */
  pendingPlan?: SubscriptionPlan | null;
  /** Tap D2 — the OPEN invoice to pay (initial payment, upgrade, renewal), if any. */
  openInvoice?: OpenInvoiceSummary | null;
}

/** `GET /subscriptions/plan-fit`: the report, and any payment waiting on it. */
export type PlanFitView = PlanFitReport & {
  heldPayment: Pick<HeldPayment, 'invoiceId' | 'planId' | 'paidAt'> | null;
};

/** A held payment is for one plan: no other plan can be picked meanwhile. */
const withoutUpgrade = (report: PlanFitReport): PlanFitReport => ({
  ...report,
  resources: report.resources.map((r) => ({
    ...r,
    resolutions: r.resolutions.filter((way) => way !== 'upgrade'),
  })),
  upgradeCandidates: [],
});

/** Why a tenant cannot start a free trial — see `SubscriptionService.trialBlockReason`. */
export type TrialBlockReason =
  | 'FREE_MODE'
  | 'ALREADY_SUBSCRIBED'
  | 'TRIAL_ACTIVE'
  | 'TRIAL_USED'
  | 'AWAITING_APPROVAL';

export interface TrialEligibility {
  eligible: boolean;
  /** Length a new trial would have (`billing.trial_duration_days`). */
  durationDays: number;
  reason: TrialBlockReason | null;
  /** Additive — when `reason` is `TRIAL_ACTIVE`: the clinic's automatic trial ends here. */
  trialEndsAt: Date | null;
}

/** Refusal of any plan purchase before the clinic's first approval (D-3). */
export const SUBSCRIBE_BEFORE_APPROVAL_MESSAGE =
  'Your clinic has to be approved by the platform before you can subscribe to a plan. Your free trial starts automatically when it is approved.';

const TRIAL_BLOCK_MESSAGE: Record<TrialBlockReason, string> = {
  FREE_MODE:
    'Free trials are not available while the platform is in free mode.',
  ALREADY_SUBSCRIBED: 'This tenant already has an active subscription',
  TRIAL_ACTIVE:
    'This clinic is already on its free trial, which started automatically when the clinic was approved. A second trial cannot be started.',
  AWAITING_APPROVAL:
    'Your free trial starts automatically when the platform approves your clinic.',
  TRIAL_USED:
    'A free trial has already been used by this tenant. Please choose a plan.',
};

/**
 * How a plan change took effect.
 *  - `switched`   — applied immediately (no payment involved: legacy provider, or a free plan);
 *  - `checkout`   — an invoice was issued; the plan switches ONLY when it is paid;
 *  - `scheduled`  — a downgrade, applied at the next renewal (`effectiveAt`);
 *  - `cleared`    — re-selecting the current plan cancelled a scheduled downgrade.
 */
export type PlanChangeMode = 'switched' | 'checkout' | 'scheduled' | 'cleared';

export interface ChangePlanResult extends SubscriptionView {
  mode: PlanChangeMode;
  invoiceId?: string;
  effectiveAt?: Date;
}

/** `GET /subscriptions/upgrade-quote`: what changing to a plan costs now. */
export interface UpgradeQuote {
  plan: { id: string; name: string; priceMinor: number };
  currentPlan: { id: string; name: string; priceMinor: number };
  currency: string;
  /**
   * `prorated`: pay the difference for the time left, the renewal date is kept.
   * `credited`: Monthly -> Yearly — the annual price minus a credit for the unused
   * month; a fresh annual cycle starts on payment (`renewsAt` is an estimate from now).
   * `full`: the new plan's full price, a fresh period from the payment (trial,
   * lapsed, free or another billing-cycle change). `none`: not an upgrade (no payment now).
   */
  mode: 'prorated' | 'credited' | 'full' | 'none';
  /** What is charged now, minor units. */
  amountMinor: number;
  /** The unused part of the current plan, credited (prorated / credited only). */
  creditMinor: number;
  /** The new plan's price for the remaining time (prorated) or its full price (credited). */
  chargeMinor: number;
  remainingDays: number;
  /**
   * The renewal date: the current period's end (kept when prorated), or one year
   * from now when credited (the annual cycle starts on payment).
   */
  renewsAt: Date;
  /** What the next renewal bills: the new plan's full price. */
  nextRenewalPriceMinor: number;
}

/**
 * Subscription lifecycle.
 *
 * Tenant isolation: `subscriptions` is tenant-scoped via the `tenant` relation,
 * so every query filters `where: { tenant: { id: tenantId } }`. The tenant is
 * always taken from the authenticated principal.
 *
 * Note on states: the enum is TRIAL | ACTIVE | PAST_DUE | CANCELLED | SUSPENDED
 * (+ GRACE_EXPIRED, PENDING_PAYMENT). There is no persisted EXPIRED — "expired"
 * is DERIVED when an otherwise-active subscription's `ends_at` is in the past
 * (see `getEffectiveStatus`).
 *
 * Payment rules (Tap migration, decisions D2/D4). They apply ONLY when the bound
 * provider can take a checkout (`BillingService.supportsCheckout`); with none
 * (the production stand-in, the dev stub) every flow below keeps its legacy
 * behaviour, so nothing is ever locked behind a payment that cannot be made.
 *  - a paid subscription starts PENDING_PAYMENT and becomes ACTIVE only when its
 *    first invoice is paid (`InvoiceSettlementService`);
 *  - an upgrade (or trial -> paid) issues an invoice and switches the plan ONLY
 *    when it is paid;
 *  - an upgrade of a paid, ACTIVE plan mid-period is PRORATED (`upgrade-proration.ts`):
 *    the clinic pays the price difference for the time left, the plan switches on
 *    payment, and `ends_at` (the renewal date) is kept, so the next renewal bills
 *    the new plan's full price. A Monthly -> Yearly upgrade of a paid, ACTIVE plan is
 *    CREDITED instead: the annual price minus the unused part of the month, with a
 *    fresh annual cycle from the payment. Trial / lapsed / free / other-cycle
 *    upgrades pay the full price for a fresh period from the payment;
 *  - a downgrade is scheduled for the next renewal (`pending_plan`), no charge.
 */
@Injectable()
export class SubscriptionService {
  private readonly logger = new Logger(SubscriptionService.name);

  constructor(
    @InjectRepository(Subscription)
    private readonly subscriptions: Repository<Subscription>,
    @InjectRepository(SubscriptionPlan)
    private readonly plans: Repository<SubscriptionPlan>,
    private readonly billing: BillingService,
    private readonly access: AccessControlService,
    private readonly platformSettings: SystemSettingService,
    private readonly emitter: EventEmitter2,
    private readonly config: ConfigService,
    @Optional() private readonly billingMode?: BillingModeService,
    // Optional for the same reason as `billingMode`: provided by this module,
    // absent only in unit tests that build the service by hand.
    @Optional() private readonly tenantTrial?: TenantTrialService,
    // Prices what the clinic used in its free trial above the plan's limits
    // (SUB-04). Optional for the same reason as the two above.
    @Optional() private readonly trialUsage?: TrialUsageService,
    // The activation gate. Optional only for hand-built units that never reach
    // it: every path that needs it refuses to run without it.
    @Optional() private readonly planFit?: PlanFitService,
  ) {}

  /** Fails closed: a plan is never activated without being checked. */
  private requirePlanFit(): PlanFitService {
    if (!this.planFit) {
      throw new Error('SubscriptionService: PlanFitService is not provided');
    }
    return this.planFit;
  }

  /**
   * `plan`, or the clinic's current plan, measured against what it holds. A
   * custom plan is visible only to the clinic that holds it (404 otherwise).
   */
  async getPlanFit(tenantId: string, planId?: string): Promise<PlanFitView> {
    // A plain read: unlike `findLiveSubscription`, it never closes a row.
    const current = await this.subscriptions.findOne({
      where: {
        tenant: { id: tenantId },
        status: Not(SubscriptionStatus.CANCELLED),
        deleted_at: IsNull(),
      },
      relations: { plan: true },
      order: { created_at: 'DESC' },
    });
    const id = planId ?? current?.plan?.id;
    if (!id) {
      throw new AppError(ErrorCode.NOT_FOUND, {
        message: 'No subscription found for this tenant',
      });
    }
    const plan = await this.getPlanForTenant(tenantId, id);
    // Judged as the payment would be: with what the invoice for it grants,
    // whether that invoice is still open or paid and held.
    const held = await findHeldPayment(this.subscriptions.manager, tenantId);
    const open = current
      ? await this.billing.findOpenInvoice(current.id)
      : null;
    const pays = open && (open.target_plan_id ?? current?.plan?.id) === plan.id;
    const report = await this.requirePlanFit().report(tenantId, plan, {
      invoiceId:
        held?.planId === plan.id ? held.invoiceId : pays ? open.id : undefined,
    });
    if (!held) return { ...report, heldPayment: null };
    const { invoiceId, planId: paidPlanId, paidAt } = held;
    return {
      ...withoutUpgrade(report),
      heldPayment: { invoiceId, planId: paidPlanId, paidAt },
    };
  }

  /**
   * Activates the plan a HELD payment was made for, now that the clinic fits it.
   * Nothing is charged: the money is already booked.
   */
  async applyPaid(tenantId: string): Promise<SubscriptionView> {
    const held = await findHeldPayment(this.subscriptions.manager, tenantId);
    if (!held) {
      throw new AppError(ErrorCode.NOT_FOUND, {
        message: 'There is no payment waiting to be applied',
      });
    }
    if (held.refunding) {
      throw new AppError(ErrorCode.CONFLICT, {
        message: 'This payment is being refunded',
      });
    }
    const plan = await this.plans.findOne({ where: { id: held.planId } });
    if (!plan) {
      throw new AppError(ErrorCode.NOT_FOUND, { message: 'Plan not found' });
    }
    // Refuses with what is over; settlement re-checks under the tenant lock.
    const assertFits = () =>
      this.requirePlanFit().assertActivatable(tenantId, plan, {
        invoiceId: held.invoiceId,
      });
    await assertFits();
    const outcome = await this.billing.applyHeldInvoice(
      tenantId,
      held.invoiceId,
    );
    if (outcome !== 'applied') {
      if (outcome === 'misfit') await assertFits();
      throw this.changedMeanwhile();
    }
    return this.withBilling(
      this.view(await this.loadWithPlan(tenantId, held.subscriptionId)),
    );
  }

  /**
   * 409 while a captured payment waits to be applied: nothing may replace the
   * plan it paid for, charge the clinic again, or give the subscription up.
   */
  private async assertNoHeldPayment(
    tenantId: string,
    manager: EntityManager = this.subscriptions.manager,
  ): Promise<void> {
    const held = await findHeldPayment(manager, tenantId);
    if (!held) return;
    throw new AppError(ErrorCode.PLAN_PAYMENT_HELD, {
      publicContext: { invoiceId: held.invoiceId },
    });
  }

  /**
   * What activating `planId` costs this clinic right now: the plan price plus
   * the trial overage, itemised (D3). Computed on the server from the clinic's
   * own usage — `create` runs the very same computation when it issues the
   * invoice, so the amount shown here is the amount charged.
   */
  async getActivationQuote(
    tenantId: string,
    planId: string,
  ): Promise<ActivationQuote> {
    const plan = await this.getActivePlan(planId);
    if (!this.trialUsage) {
      return {
        plan: { id: plan.id, name: plan.name, priceMinor: toMinor(plan.price) },
        currency: await this.platformSettings.getTyped<string>(
          SettingKey.DEFAULT_CURRENCY,
        ),
        trial: null,
        overageSkipped: 'NO_TRIAL',
        lines: [],
        notCharged: [],
        overageMinor: 0,
        totalMinor: toMinor(plan.price),
      };
    }
    return this.trialUsage.quote(tenantId, plan);
  }

  // ───────────────────────────── Plans ───────────────────────────────────── //

  /** Active plans available to subscribe to (global catalogue, not tenant-scoped). */
  listPlans(): Promise<SubscriptionPlan[]> {
    return (
      this.plans
        .find({
          // Custom (negotiated) plans are assigned by a super admin and never
          // self-served: not listed, not subscribable by a clinic.
          where: { is_active: true, is_custom: false },
          order: { price: 'ASC' },
        })
        // A price-0 plan is listed only when it is the flagged public free tier —
        // the same rule `getActivePlan` enforces, so nothing is offered then refused.
        .then((rows) => rows.filter((p) => isSelfSubscribablePlan(p)))
    );
  }

  async getPlan(id: string): Promise<SubscriptionPlan> {
    const plan = await this.plans.findOne({ where: { id } });
    if (!plan) {
      throw new AppError(ErrorCode.NOT_FOUND, { message: 'Plan not found' });
    }
    return plan;
  }

  /**
   * Plan detail for a CLINIC (GAP-24). The catalogue lists only public plans, but
   * `getPlan(id)` answered for any id — so any clinic user could read another
   * clinic's negotiated price and limits. A custom plan is returned only to a
   * tenant that currently holds a subscription to it, and answers 404 (the same
   * as an unknown id, so its existence is not disclosed) to everyone else.
   */
  async getPlanForTenant(
    tenantId: string,
    id: string,
  ): Promise<SubscriptionPlan> {
    const plan = await this.getPlan(id);
    if (!plan.is_custom) return plan;
    const mine = await this.subscriptions.findOne({
      where: {
        tenant: { id: tenantId },
        plan: { id },
        deleted_at: IsNull(),
      },
      select: { id: true },
    });
    if (!mine) {
      throw new AppError(ErrorCode.NOT_FOUND, { message: 'Plan not found' });
    }
    return plan;
  }

  // ─────────────────────────── Subscription ──────────────────────────────── //

  /**
   * Why this tenant cannot start a free trial right now, or `null` when it can.
   * The ONE statement of the trial rules: `create` enforces it and
   * `GET /subscriptions/trial-eligibility` reports it, so the button the clinic
   * sees and the refusal the server gives cannot disagree.
   *
   * - `FREE_MODE`: in free mode (Mode A) nobody's access is limited by a
   *   subscription, so a trial countdown would be misleading.
   * - `ALREADY_SUBSCRIBED`: a live (non-cancelled) subscription exists.
   * - `TRIAL_USED` (FIN-005): one trial per tenant. A cancelled subscription no
   *   longer blocks creating a new one, so cancel → create could restart the
   *   trial forever. Derived from history (including soft-deleted rows), so it
   *   also covers tenants that trialled before this rule existed — no new column.
   *   Also `TRIAL_USED` once the clinic's automatic trial
   *   (`tenants.trial_started_at`, stamped at first approval in either mode)
   *   has ended — that WAS its one trial, so a plan trial on top would be a
   *   second.
   * - `TRIAL_ACTIVE`: that automatic trial is still running — the clinic
   *   already has free access, and the button must not restart or extend it.
   * - `AWAITING_APPROVAL`: the clinic has never been approved, so its automatic
   *   trial is still to come; a plan trial now would run down while it cannot
   *   use the product and would cost it the automatic one.
   */
  async trialBlockReason(tenantId: string): Promise<TrialBlockReason | null> {
    // Optional dependency: only absent in unit tests that do not exercise modes.
    if (this.billingMode && !(await this.billingMode.isPaidMode())) {
      return 'FREE_MODE';
    }
    if (await this.tenantTrial?.getActive(tenantId)) return 'TRIAL_ACTIVE';
    if (await this.findLiveSubscription(tenantId)) return 'ALREADY_SUBSCRIBED';
    const previous = await this.subscriptions.count({
      where: { tenant: { id: tenantId } },
      withDeleted: true,
    });
    if (previous > 0) return 'TRIAL_USED';
    if (await this.tenantTrial?.hasHadTrial(tenantId)) return 'TRIAL_USED';
    if (await this.tenantTrial?.awaitsFirstApproval(tenantId)) {
      return 'AWAITING_APPROVAL';
    }
    return null;
  }

  /** Server-side answer for the billing page's "Start free trial" action. */
  async getTrialEligibility(tenantId: string): Promise<TrialEligibility> {
    const [reason, durationDays] = await Promise.all([
      this.trialBlockReason(tenantId),
      this.platformSettings.getTyped<number>(SettingKey.TRIAL_DURATION_DAYS),
    ]);
    const trialEndsAt =
      reason === 'TRIAL_ACTIVE'
        ? ((await this.tenantTrial?.getActive(tenantId))?.endsAt ?? null)
        : null;
    return { eligible: reason === null, durationDays, reason, trialEndsAt };
  }

  private async findLiveSubscription(
    tenantId: string,
  ): Promise<Subscription | null> {
    const row = await this.subscriptions.findOne({
      where: {
        tenant: { id: tenantId },
        status: Not(SubscriptionStatus.CANCELLED),
        deleted_at: IsNull(),
      },
    });
    // A subscription that has ended for good is not live, whether or not the
    // sweep has caught up yet — and it must be CLOSED before a new one is created
    // (one live subscription per tenant is a unique index).
    if (row && (await this.closeIfEnded(tenantId, row))) return null;
    return row;
  }

  /**
   * A non-renewing subscription (cancel at period end, a legacy trial) whose term
   * is over is already CANCELLED in every read (`effectiveSubscriptionStatus`);
   * the sweep only catches the stored column up, once a day. A clinic acting
   * before that — resubscribing, reactivating — must not be told it still has a
   * subscription, so the same close is applied here, conditionally: only while the
   * row is still the one read and still not renewing.
   */
  private async closeIfEnded(
    tenantId: string,
    row: Subscription,
  ): Promise<boolean> {
    if (row.status === SubscriptionStatus.CANCELLED) return true;
    const now = new Date();
    if (!endedForGood(row, now)) return false;
    const res = await this.subscriptions.update(
      row.status === SubscriptionStatus.TRIAL
        ? {
            id: row.id,
            status: SubscriptionStatus.TRIAL,
            ends_at: LessThanOrEqual(now),
            deleted_at: IsNull(),
          }
        : {
            id: row.id,
            status: row.status,
            auto_renew: false,
            ends_at: LessThanOrEqual(now),
            deleted_at: IsNull(),
          },
      { status: SubscriptionStatus.CANCELLED },
    );
    if (!res.affected) return false; // it changed under us: not ended after all
    row.status = SubscriptionStatus.CANCELLED;
    this.access.invalidate(tenantId);
    return true;
  }

  async create(
    tenantId: string,
    dto: CreateSubscriptionDto,
  ): Promise<SubscriptionView & { planFit?: PlanFitReport }> {
    const plan = await this.getActivePlan(dto.planId);

    if (dto.startTrial) {
      const reason = await this.trialBlockReason(tenantId);
      if (reason) {
        throw new AppError(ErrorCode.CONFLICT, {
          message: TRIAL_BLOCK_MESSAGE[reason],
        });
      }
    } else {
      // D-3 / BAO-04: nothing is bought before the platform has approved the
      // clinic. It cannot use the product until then, and a subscription row
      // created now (an abandoned checkout, a plan chosen blind) would sit in its
      // history and cost it the automatic trial it is owed at approval.
      if (await this.tenantTrial?.awaitsFirstApproval(tenantId)) {
        throw new AppError(ErrorCode.CONFLICT, {
          message: SUBSCRIBE_BEFORE_APPROVAL_MESSAGE,
        });
      }
      if (await this.findLiveSubscription(tenantId)) {
        throw new AppError(ErrorCode.CONFLICT, {
          message: TRIAL_BLOCK_MESSAGE.ALREADY_SUBSCRIBED,
        });
      }
      await this.assertPaidPlanChargeable(plan);
    }

    const startsAt = new Date();
    let endsAt: Date;
    let status: SubscriptionStatus;
    // D2 — a PAID plan waits for its payment, but only where a payment can be taken.
    const awaitsPayment =
      !dto.startTrial && this.isPaid(plan) && this.billing.supportsCheckout;

    if (dto.startTrial) {
      const trialDays = await this.platformSettings.getTyped<number>(
        SettingKey.TRIAL_DURATION_DAYS,
      );
      endsAt = new Date(startsAt.getTime() + trialDays * 86_400_000);
      status = SubscriptionStatus.TRIAL;
    } else {
      // For PENDING_PAYMENT these dates are provisional: settling the invoice
      // restarts the period from the moment of payment.
      endsAt = computeNextPeriodEnd(startsAt, plan);
      status = awaitsPayment
        ? SubscriptionStatus.PENDING_PAYMENT
        : SubscriptionStatus.ACTIVE;
    }

    // Active at once (a free plan, or no online payment): the gate is here. One
    // that awaits payment is created either way and gated at the payment.
    if (status === SubscriptionStatus.ACTIVE) {
      await this.requirePlanFit().assertActivatable(tenantId, plan);
    }

    const subscription = await this.subscriptions.save(
      this.subscriptions.create({
        tenant: { id: tenantId } as Tenant,
        plan: { id: plan.id } as SubscriptionPlan,
        status,
        starts_at: startsAt,
        ends_at: endsAt,
        auto_renew: dto.autoRenew ?? true,
      }),
    );

    // Issue the first invoice for paid (non-trial) subscriptions.
    if (status !== SubscriptionStatus.TRIAL) {
      try {
        const currency = await this.platformSettings.getTyped<string>(
          SettingKey.DEFAULT_CURRENCY,
        );
        // SUB-04 / D3: leaving the free trial costs the plan price plus what the
        // trial used above the plan's limits. Priced HERE, on the server, from the
        // clinic's own rows — never from a figure the client sends.
        // Only monthly meters are priced (excess capacity must pass the gate), and
        // only where a payment is actually taken (`awaitsPayment`): the overage is
        // settled by the payment of THIS invoice.
        const quote =
          this.trialUsage && awaitsPayment
            ? await this.trialUsage.quote(tenantId, plan, startsAt)
            : null;
        const invoice = await this.billing.generateInvoice(
          tenantId,
          subscription.id,
          quote ? fromMinor(quote.totalMinor) : Number(plan.price),
          startsAt,
          endsAt,
          currency,
          InvoiceStatus.OPEN,
          awaitsPayment
            ? {
                kind: SubscriptionInvoiceKind.INITIAL,
                targetPlanId: plan.id,
                provider: this.billing.providerName,
              }
            : {},
        );
        // The breakdown is written with the invoice and must add up to it.
        if (quote)
          await insertInvoiceLines(this.subscriptions.manager, invoice, quote);
      } catch (err) {
        // FIN-S8: never leave a subscription without its invoice — a PENDING one
        // would have nothing to pay for a week. The row was created a moment ago
        // and nothing else references it yet.
        await this.subscriptions
          .delete({ id: subscription.id })
          .catch(() => undefined);
        throw err;
      }
    }

    // The tenant just moved from "no subscription" to a subscription — every
    // cached capability decision for it is now wrong in BOTH directions
    // (previously-denied features open, and previously-unmetered ones become
    // PLAN_ENFORCED).
    this.access.invalidate(tenantId);

    const view = await this.withBilling(
      this.view(await this.loadWithPlan(tenantId, subscription.id)),
    );

    if (status === SubscriptionStatus.TRIAL) {
      this.emitter.emit(
        SubscriptionTrialStartedEvent.eventName,
        new SubscriptionTrialStartedEvent(
          tenantId,
          subscription.id,
          plan.id,
          endsAt,
        ),
      );
    } else if (status === SubscriptionStatus.ACTIVE) {
      this.emitter.emit(
        SubscriptionActivatedEvent.eventName,
        new SubscriptionActivatedEvent(tenantId, subscription.id, plan.id),
      );
    }
    // PENDING_PAYMENT: nothing is activated yet — the settle path emits
    // SubscriptionActivatedEvent when the first invoice is paid.

    if (status !== SubscriptionStatus.PENDING_PAYMENT || !this.planFit) {
      return view;
    }
    // So the client can show what stands between this clinic and the payment.
    // The subscription is already saved: a failed report must not read as a
    // failed subscribe (the client can ask again, and the payment is gated).
    const planFit = await this.planFit
      .report(tenantId, plan, { invoiceId: view.openInvoice?.id })
      .catch((err: unknown) => {
        this.logger.warn(
          `plan-fit report failed after subscribe: ${(err as Error)?.message}`,
        );
        return undefined;
      });
    return { ...view, planFit };
  }

  /**
   * The tenant's current subscription (most recent, non-deleted) + computed
   * status.
   *
   * T046 (015-db-api-efficiency-audit, P7-2/ORM-001): same fix as T045 —
   * `findOne` unconditionally sets `take: 1` internally (research.md R-01),
   * so the `relations: { plan: true }` join here cost 2 round trips. `plan`
   * stays a real `leftJoinAndSelect` (its columns are read by `this.view()`),
   * the tenant filter moves to the FK column resolved from entity metadata
   * (R-11), and `.limit(1)` replaces the implicit `take: 1` (R-10). The
   * hand-written `deleted_at IS NULL` is dropped — `Subscription` has
   * `@DeleteDateColumn`, so the query builder injects the identical
   * predicate for the main alias automatically.
   */
  async getCurrent(tenantId: string): Promise<SubscriptionView> {
    const tenantFk = this.fk(this.subscriptions, 'tenant');
    const subscription = await this.subscriptions
      .createQueryBuilder('s')
      .leftJoinAndSelect('s.plan', 'plan')
      .leftJoinAndSelect('s.pending_plan', 'pending_plan')
      .where(`s."${tenantFk}" = :tenantId`, { tenantId })
      .orderBy('s.created_at', 'DESC')
      .limit(1)
      .getOne();
    if (!subscription) {
      throw new AppError(ErrorCode.NOT_FOUND, {
        message: 'No subscription found for this tenant',
      });
    }
    return this.withBilling(this.view(subscription));
  }

  async changePlan(
    tenantId: string,
    dto: ChangePlanDto,
  ): Promise<ChangePlanResult> {
    const current = await this.getActiveSubscription(tenantId);
    // GAP-02: a platform suspension outranks every clinic-driven change, on every
    // path (with or without a checkout provider, free or paid target plan).
    this.assertNotSuspended(current);
    await this.assertNoHeldPayment(tenantId);
    if (current.plan.id === dto.planId) {
      // Re-selecting the current plan withdraws a scheduled downgrade; with
      // nothing scheduled it is still the same conflict as before.
      if (current.pending_plan) {
        // Only while it is still the downgrade the clinic saw (not yet applied).
        const written = await this.patch(
          current,
          { pending_plan: null },
          { plan: true, pendingPlan: true },
        );
        if (!written) throw this.changedMeanwhile();
        const view = await this.withBilling(
          this.view(await this.loadWithPlan(tenantId, current.id)),
        );
        return { ...view, mode: 'cleared' };
      }
      throw new AppError(ErrorCode.CONFLICT, {
        message: 'The subscription is already on this plan',
      });
    }
    const newPlan = await this.getActivePlan(dto.planId);

    if (!this.billing.supportsCheckout) {
      // SUB-17: applied at once, so never move a clinic onto a plan its holdings
      // already exceed — caps only refuse NEW rows.
      await assertPlanFits(this.subscriptions.manager, tenantId, newPlan);
      await this.assertPaidPlanChargeable(newPlan);
      return this.changePlanImmediately(tenantId, current, newPlan);
    }
    return this.changePlanWithPayment(tenantId, current, newPlan);
  }

  async cancel(
    tenantId: string,
    dto: CancelSubscriptionDto,
  ): Promise<SubscriptionView> {
    const current = await this.getActiveSubscription(tenantId);
    await this.assertNoHeldPayment(tenantId);

    const neverPaid = current.status === SubscriptionStatus.PENDING_PAYMENT;
    // FIN-S1: a clinic that is paying right now must not have its invoice voided
    // under the hosted page — the money would be captured and then not booked.
    if (neverPaid) await this.assertNoLivePaymentOnOpenInvoice(current.id);
    const immediate = neverPaid || !dto.cancelAtPeriodEnd;
    if (!immediate && !current.auto_renew) {
      // Already set to end at period end: nothing to change, nothing to announce.
      return this.withBilling(
        this.view(await this.loadWithPlan(tenantId, current.id)),
      );
    }
    if (immediate) {
      // Immediate cancellation. A subscription that was never paid has no period
      // to keep, so "at period end" would only leave it stuck PENDING_PAYMENT.
      // Nothing is left for a scheduled downgrade to apply to. Only while the
      // status is still the one read: a payment that just activated it wins.
      const written = await this.patchUnlessHeld(
        tenantId,
        current,
        {
          auto_renew: false,
          status: SubscriptionStatus.CANCELLED,
          pending_plan: null,
        },
        { status: true },
      );
      if (!written) throw this.changedMeanwhile();
      current.status = SubscriptionStatus.CANCELLED;
    } else {
      // At period end only auto-renew changes: status/access stay until ends_at,
      // and a scheduled downgrade is KEPT — it still takes effect at ends_at
      // (`ScheduledPlanChangeService`), and turning auto-renew back on has the
      // renewal bill it as before.
      await this.patch(current, { auto_renew: false });
      // The renewal invoice for the term it will not start is moot — and once
      // `ends_at` passes the subscription is CANCELLED, which cannot apply a
      // payment for it. A payment in flight is left alone (never orphan money);
      // turning auto-renew back on lets the renewal job bill the next term afresh.
      await this.billing.voidSupersededOpenInvoices(
        current.id,
        'Cancelled at period end',
        'renewal',
      );
    }
    current.auto_renew = false;
    if (neverPaid) {
      // Nothing to collect any more; a payment that still arrives for the voided
      // invoice is not booked and raises an ALERT in the settle path.
      // Conditional void: a checkout opened since the check above keeps its
      // invoice (a capture on it is then flagged for review, never lost).
      await this.billing.voidSupersededOpenInvoices(
        current.id,
        'Subscription cancelled before payment',
        'all',
      );
    }
    if (!neverPaid && current.status === SubscriptionStatus.CANCELLED) {
      // Immediate cancellation of a paid subscription: its unpaid invoices (an open
      // renewal, say) have nothing left to apply to. Only the ones nobody is paying
      // right now — a live checkout / unresolved charge keeps its invoice.
      await this.billing.voidSupersededOpenInvoices(
        current.id,
        'Subscription cancelled',
        'all',
      );
    }
    // An immediate cancellation must stop access now, not at the next TTL.
    this.access.invalidate(tenantId);

    const view = await this.withBilling(
      this.view(await this.loadWithPlan(tenantId, current.id)),
    );
    this.emitter.emit(
      SubscriptionCancelledEvent.eventName,
      new SubscriptionCancelledEvent(
        tenantId,
        current.id,
        neverPaid ? false : (dto.cancelAtPeriodEnd ?? false),
      ),
    );
    return view;
  }

  async reactivate(tenantId: string): Promise<SubscriptionView> {
    const subscription = await this.subscriptions.findOne({
      where: { tenant: { id: tenantId }, deleted_at: IsNull() },
      relations: { plan: true, pending_plan: true },
      order: { created_at: 'DESC' },
    });
    if (!subscription) {
      throw new AppError(ErrorCode.NOT_FOUND, {
        message: 'No subscription found for this tenant',
      });
    }
    // Ended for good but not yet written down: it is CANCELLED, so it comes back
    // through payment like any other lapsed subscription — never by merely
    // switching auto-renew back on.
    await this.closeIfEnded(tenantId, subscription);
    // GAP-02: the free-plan / no-checkout branch below goes straight to ACTIVE, so
    // the suspension must be refused BEFORE branching, not only on the paid path.
    this.assertNotSuspended(subscription);
    await this.assertNoHeldPayment(tenantId);
    if (subscription.status === SubscriptionStatus.ACTIVE) {
      return this.resumeAutoRenew(tenantId, subscription);
    }

    if (!this.billing.supportsCheckout || !this.isPaid(subscription.plan)) {
      await this.assertPaidPlanChargeable(subscription.plan);
      return this.reactivateImmediately(tenantId, subscription);
    }
    return this.reactivateWithPayment(tenantId, subscription);
  }

  // ─────────────────── Cross-module access validation ────────────────────── //

  /**
   * Computes the effective status, live-deriving past the raw column when the
   * background transition sweep (`subscriptions.processor.ts`) hasn't caught
   * up yet: ACTIVE/TRIAL past `ends_at` reads as PAST_DUE; PAST_DUE whose
   * grace window (from `grace_started_at` + `graceDurationDays`) has elapsed
   * reads as GRACE_EXPIRED. CANCELLED/SUSPENDED (terminal), an
   * already-GRACE_EXPIRED row and PENDING_PAYMENT (whose dates are provisional
   * until it is paid) pass through unchanged.
   */
  getEffectiveStatus(
    subscription: Subscription,
    graceDurationDays: number = resolveGraceDays(this.config),
  ): EffectiveStatus {
    return effectiveSubscriptionStatus(subscription, graceDurationDays);
  }

  /**
   * Whether the subscription alone grants platform access. Mirrors
   * `AccessControlService`'s own rule (the authority): since owner decision D2
   * a subscription past its grace window (GRACE_EXPIRED) is a FULL lock, so it
   * is not usable — alongside CANCELLED/SUSPENDED and a subscription that has
   * not been paid for yet (PENDING_PAYMENT). Distinct from
   * `assertBillableActionAllowed`, the lapsed-tenant write refusal.
   */
  isUsable(subscription: Subscription, graceDurationDays?: number): boolean {
    const effective = this.getEffectiveStatus(subscription, graceDurationDays);
    return (
      effective !== SubscriptionStatus.GRACE_EXPIRED &&
      effective !== SubscriptionStatus.CANCELLED &&
      effective !== SubscriptionStatus.SUSPENDED &&
      effective !== SubscriptionStatus.PENDING_PAYMENT
    );
  }

  /**
   * The ONE named state the clinic UI renders its lock screen and countdown
   * banner from (SUB-03) — derived from the access decision, never re-derived by
   * the client. Tenant-scoped; callable by any staff member of the clinic.
   */
  async getAccessState(tenantId: string): Promise<ClinicAccessStateView> {
    const [decision, trialWindow, current] = await Promise.all([
      this.access.resolve(tenantId, null),
      this.tenantTrial?.getWindow(tenantId) ?? Promise.resolve(null),
      this.subscriptions.findOne({
        where: { tenant: { id: tenantId }, deleted_at: IsNull() },
        order: { created_at: 'DESC' },
      }),
    ]);
    const graceDays = resolveGraceDays(this.config);
    const reconciliation =
      decision.allowed || decision.tenantBlock
        ? null
        : await this.access.planReconciliation(tenantId);
    const state = deriveClinicAccessState({
      decision,
      trialWindow,
      currentSubscriptionStatus: current
        ? this.getEffectiveStatus(current, graceDays)
        : null,
      graceDays,
      now: new Date(),
    });
    return {
      ...state,
      reconciliation: reconciliation && {
        pendingPlanId: reconciliation.planId,
        exceeded: reconciliation.exceeded,
        allowedPaths: managePathsFor(reconciliation.exceeded),
      },
    };
  }

  /**
   * FND-031/FR-B007 — throws once a subscription is GRACE_EXPIRED. Callers
   * are the same call sites FND-034 already gates (appointments, campaigns,
   * WhatsApp sends, AI turns) plus any other billable/state-mutating action —
   * read-only endpoints must NEVER call this.
   */
  async assertBillableActionAllowed(tenantId: string): Promise<void> {
    // The ONE rule lives in the access decision (`isBillableAllowed`): this used
    // to read the newest subscription itself and refuse on GRACE_EXPIRED alone,
    // so a tenant in platform FREE mode, on a running trial or holding an admin
    // free-access grant — all of which outrank a stale subscription row — was
    // refused here while the HTTP write gate, asking the decision, let it in.
    if (!(await this.access.isBillableAllowed(tenantId))) {
      throw new AppError(ErrorCode.SUBSCRIPTION_GRACE_EXPIRED);
    }
  }

  // NOTE: a pass-through `assertUsable(tenantId)` used to live here, delegating
  // to `AccessControlService`. It had no callers, and as a tenant-WIDE check it
  // could never carry the capability a route was gating — so anything that did
  // adopt it would have re-introduced exactly the split this work removed
  // (admitted by the guard, refused here). Gate on `AccessControlService`
  // directly, with the FeatureKey in hand.

  // ───────────────────────── Plan change: no payment ─────────────────────── //

  /**
   * Legacy behaviour (no provider can take a checkout): the plan switches at
   * once and an invoice for the new price is issued.
   *
   * The old code issued that invoice for the SAME period as the subscription's
   * existing one, which `UQ_sub_invoice_period` (and the one-OPEN-invoice index)
   * rejects — a second plan change in a period was a 500. The superseded OPEN
   * invoice is now voided and the change invoice starts at the moment of change.
   */
  private async changePlanImmediately(
    tenantId: string,
    current: Subscription,
    newPlan: SubscriptionPlan,
  ): Promise<ChangePlanResult> {
    // Guarded on the plan and status this request read: two concurrent changes
    // both passed the "not already on this plan" check on the unlocked read, and
    // an unguarded `save()` let both switch, void and invoice (one of them could
    // then hit the one-OPEN-invoice index). Only one UPDATE matches; the loser is
    // refused like every other plan-change race.
    const written = await this.patch(
      current,
      {
        plan: { id: newPlan.id } as SubscriptionPlan,
        status: SubscriptionStatus.ACTIVE,
        pending_plan: null,
      },
      { plan: true, status: true },
    );
    if (!written) throw this.changedMeanwhile();
    current.plan = { id: newPlan.id } as SubscriptionPlan;
    current.status = SubscriptionStatus.ACTIVE;
    current.pending_plan = null;
    // Plan entitlement (`feature_plans`) and every plan limit are keyed off the
    // plan id that just changed.
    this.access.invalidate(tenantId);

    await this.billing.voidOpenInvoices(
      current.id,
      'Superseded by a plan change',
    );
    // Proration is abstracted: issue an invoice for the new plan price.
    const now = new Date();
    const currency = await this.platformSettings.getTyped<string>(
      SettingKey.DEFAULT_CURRENCY,
    );
    await this.billing.generateInvoice(
      tenantId,
      current.id,
      Number(newPlan.price),
      now,
      current.ends_at > now
        ? current.ends_at
        : computeNextPeriodEnd(now, newPlan),
      currency,
    );

    const view = await this.withBilling(
      this.view(await this.loadWithPlan(tenantId, current.id)),
    );
    this.emitter.emit(
      SubscriptionPlanChangedEvent.eventName,
      new SubscriptionPlanChangedEvent(tenantId, current.id, newPlan.id),
    );
    return { ...view, mode: 'switched' };
  }

  // ───────────────────────── Plan change: with payment ───────────────────── //

  private async changePlanWithPayment(
    tenantId: string,
    current: Subscription,
    newPlan: SubscriptionPlan,
  ): Promise<ChangePlanResult> {
    if (current.status === SubscriptionStatus.SUSPENDED) {
      throw new AppError(ErrorCode.CONFLICT, {
        message: 'This subscription is suspended — contact support',
      });
    }
    // A free plan needs no payment: switch at once (nothing to charge). Nothing
    // is paid, so the fit is checked here.
    if (!this.isPaid(newPlan)) {
      await assertPlanFits(this.subscriptions.manager, tenantId, newPlan);
      return this.switchToFreePlan(tenantId, current, newPlan);
    }

    // The two branches below only issue an invoice. The plan applies on payment,
    // and the activation gate stands in front of that payment: a clinic must be
    // able to pick a plan it does not fit yet, to buy add-ons for it or to
    // reduce its usage against it.

    // Not paid for yet: choosing another plan just re-quotes the first invoice.
    if (current.status === SubscriptionStatus.PENDING_PAYMENT) {
      return this.requoteUnpaid(tenantId, current, newPlan);
    }

    const currentPrice = Number(current.plan.price);
    const newPrice = Number(newPlan.price);
    const isUpgrade =
      current.status === SubscriptionStatus.TRIAL || newPrice > currentPrice;

    if (isUpgrade) {
      return this.issueUpgrade(tenantId, current, newPlan);
    }

    // Downgrade (or same price): no charge now; it takes effect at the next renewal.
    // Decided against the plan and status read above: if a payment changed them
    // meanwhile, this comparison is stale and the clinic must decide again.
    await assertPlanFits(this.subscriptions.manager, tenantId, newPlan);
    const written = await this.patch(
      current,
      { pending_plan: { id: newPlan.id } as SubscriptionPlan },
      { plan: true, status: true },
    );
    if (!written) throw this.changedMeanwhile();
    const view = await this.withBilling(
      this.view(await this.loadWithPlan(tenantId, current.id)),
    );
    return { ...view, mode: 'scheduled', effectiveAt: current.ends_at };
  }

  /**
   * Whether an OPEN upgrade quote for the plan being asked for is still the quote a
   * new request would issue — so a repeated request hands it back instead of
   * stacking another one. A prorated quote shrinks as the period runs down, so it
   * is reused only for a short while and only against the period it was priced for;
   * a quote of the other kind (full price vs prorated) is never reused.
   */
  private openQuoteStillHolds(
    open: SubscriptionInvoice,
    newPlan: SubscriptionPlan,
    current: Subscription,
    proration: UpgradeProration | null,
    credit: CycleChangeCredit | null,
    now: Date,
  ): boolean {
    const prorated = isProratedUpgradeInvoice(open, newPlan);
    const credited = !prorated && isCreditedCycleChangeInvoice(open, newPlan);
    const issuedAt = (open.issued_at ?? open.period_start).getTime();
    const fresh = now.getTime() - issuedAt < UPGRADE_QUOTE_REUSE_MS;
    if (proration) {
      return (
        prorated &&
        open.period_end.getTime() === current.ends_at.getTime() &&
        fresh
      );
    }
    if (credit) {
      // Still backed by the same month, and recent: the credit shrinks as the
      // month runs down.
      return (
        credited && fresh && creditedQuoteIsCurrent(open, current, newPlan, now)
      );
    }
    return !prorated && !credited;
  }

  /**
   * What upgrading to `planId` costs right now, read-only. `issueUpgrade` runs the
   * same computation when it issues the invoice, so the amount shown is the amount
   * charged (to the cent, at the moment the invoice is issued — a prorated amount
   * shrinks slowly as the period runs down).
   */
  async getUpgradeQuote(
    tenantId: string,
    planId: string,
  ): Promise<UpgradeQuote> {
    const current = await this.getActiveSubscription(tenantId);
    const newPlan = await this.getActivePlan(planId);
    const currency = await this.platformSettings.getTyped<string>(
      SettingKey.DEFAULT_CURRENCY,
    );
    const base = {
      plan: {
        id: newPlan.id,
        name: newPlan.name,
        priceMinor: toMinor(newPlan.price),
      },
      currentPlan: {
        id: current.plan.id,
        name: current.plan.name,
        priceMinor: toMinor(current.plan.price),
      },
      currency,
      renewsAt: current.ends_at,
    };
    const isUpgrade =
      current.plan.id !== newPlan.id &&
      (current.status === SubscriptionStatus.TRIAL ||
        Number(newPlan.price) > Number(current.plan.price));
    if (!isUpgrade) {
      return {
        ...base,
        mode: 'none',
        amountMinor: 0,
        creditMinor: 0,
        chargeMinor: 0,
        remainingDays: 0,
        nextRenewalPriceMinor: toMinor(newPlan.price),
      };
    }
    const at = new Date();
    const proration = quoteUpgradeProration(current, newPlan, at);
    const credit = proration
      ? null
      : quoteCycleChangeCredit(current, newPlan, at);
    if (credit) {
      return {
        ...base,
        mode: 'credited',
        amountMinor: credit.amountMinor,
        creditMinor: credit.creditMinor,
        chargeMinor: credit.chargeMinor,
        remainingDays: Math.ceil(credit.remainingMs / 86_400_000),
        renewsAt: credit.periodEnd,
        nextRenewalPriceMinor: toMinor(newPlan.price),
      };
    }
    if (!proration) {
      return {
        ...base,
        mode: 'full',
        amountMinor: toMinor(newPlan.price),
        creditMinor: 0,
        chargeMinor: toMinor(newPlan.price),
        remainingDays: 0,
        nextRenewalPriceMinor: toMinor(newPlan.price),
      };
    }
    return {
      ...base,
      mode: 'prorated',
      amountMinor: proration.amountMinor,
      creditMinor: proration.creditMinor,
      chargeMinor: proration.chargeMinor,
      remainingDays: Math.ceil(proration.remainingMs / 86_400_000),
      nextRenewalPriceMinor: toMinor(newPlan.price),
    };
  }

  /**
   * Upgrade (or trial -> paid): an invoice is issued and the plan switches ONLY when it is paid.
   * Mid-period on a paid ACTIVE plan the invoice is the prorated difference and ends at the
   * unchanged renewal date (see `upgrade-proration.ts`).
   */
  private async issueUpgrade(
    tenantId: string,
    current: Subscription,
    newPlan: SubscriptionPlan,
  ): Promise<ChangePlanResult> {
    const now = new Date();
    // Mid-period upgrade of a paid, active plan: the clinic pays only the
    // difference for the time left and keeps its renewal date. `null` = not a
    // prorated case (trial, lapsed, free, other cycle...): the full price, a fresh
    // period, exactly as before.
    const proration = quoteUpgradeProration(current, newPlan, now);
    // Monthly -> Yearly of a paid, active plan: the annual price minus a credit
    // for the unused month; the annual cycle starts on payment.
    const credit = proration
      ? null
      : quoteCycleChangeCredit(current, newPlan, now);

    const open = await this.billing.findOpenInvoice(current.id);
    if (open) {
      const sameQuote =
        open.kind === SubscriptionInvoiceKind.UPGRADE &&
        open.target_plan_id === newPlan.id &&
        // A duplicate request hands back the invoice already open — but only while
        // it still says what a new quote would (a payment in flight always stays).
        (this.billing.isPaymentInFlight(open) ||
          this.openQuoteStillHolds(
            open,
            newPlan,
            current,
            proration,
            credit,
            now,
          ));
      if (sameQuote) {
        // The clinic clicked again: hand back the invoice that is already open.
        const view = await this.withBilling(
          this.view(await this.loadWithPlan(tenantId, current.id)),
        );
        return { ...view, mode: 'checkout', invoiceId: open.id };
      }
      // A hosted checkout was opened on it: what Tap says about that charge
      // decides, not our checkout timer — a captured charge is booked (never
      // voided under the payer), a dead one stops counting as in flight.
      const hosted = await this.billing.reconcileHostedCheckout(open);
      if (hosted === 'paid') {
        // That payment may itself have changed the plan or the period: decide
        // again from what is now true.
        // Booked but not applied: the clinic owes nothing more, it must fit.
        await this.assertNoHeldPayment(tenantId);
        const fresh = await this.loadWithPlan(tenantId, current.id);
        if (fresh.plan.id === newPlan.id) {
          const view = await this.withBilling(this.view(fresh));
          return { ...view, mode: 'switched' };
        }
        return this.changePlanWithPayment(tenantId, fresh, newPlan);
      }

      // An invoice that bills a real period (a renewal, a first payment, a
      // reactivation) is money owed: it is paid first, whatever auto-renew says.
      // Only an upgrade quote or a legacy invoice (kind NULL — which settles as
      // nothing and which the renewal sweep itself supersedes) may be replaced.
      const supersedable =
        open.kind == null || open.kind === SubscriptionInvoiceKind.UPGRADE;
      if (!supersedable) {
        throw new AppError(ErrorCode.CONFLICT, {
          message: 'Pay the open invoice before changing your plan',
          publicContext: { invoiceId: open.id, kind: open.kind },
        });
      }
      if (hosted === 'pending' || this.billing.isPaymentInFlight(open)) {
        throw new AppError(ErrorCode.CONFLICT, {
          message:
            'A payment for the open invoice is in progress — finish it or try again shortly',
          publicContext: { invoiceId: open.id, kind: open.kind },
        });
      }
      // Atomic: voids only while still nobody is paying it.
      const voided = await this.billing.voidSupersededOpenInvoices(
        current.id,
        'Superseded by a new plan quote',
      );
      if (voided === 0) {
        throw new AppError(ErrorCode.CONFLICT, {
          message:
            'A payment for the open invoice is in progress — finish it or try again shortly',
          publicContext: { invoiceId: open.id, kind: open.kind },
        });
      }
    }

    const currency = await this.platformSettings.getTyped<string>(
      SettingKey.DEFAULT_CURRENCY,
    );
    const invoice = await this.billing.generateInvoice(
      tenantId,
      current.id,
      proration
        ? fromMinor(proration.amountMinor)
        : credit
          ? fromMinor(credit.amountMinor)
          : Number(newPlan.price),
      // Credited: starts at the exact instant the credit was valued at, so
      // checkout and settlement can re-run the quote and get the same amount.
      credit ? credit.periodStart : now,
      // Prorated: the invoice ends at the UNCHANGED renewal date.
      proration
        ? proration.periodEnd
        : credit
          ? credit.periodEnd
          : computeNextPeriodEnd(now, newPlan),
      currency,
      InvoiceStatus.OPEN,
      {
        kind: SubscriptionInvoiceKind.UPGRADE,
        targetPlanId: newPlan.id,
        provider: this.billing.providerName,
      },
    );
    const view = await this.withBilling(
      this.view(await this.loadWithPlan(tenantId, current.id)),
    );
    return { ...view, mode: 'checkout', invoiceId: invoice.id };
  }

  /** PENDING_PAYMENT: nothing is paid, so another plan simply replaces the unpaid quote. */
  private async requoteUnpaid(
    tenantId: string,
    current: Subscription,
    newPlan: SubscriptionPlan,
  ): Promise<ChangePlanResult> {
    const open = await this.billing.findOpenInvoice(current.id);
    if (open && this.billing.isPaymentInFlight(open)) {
      throw new AppError(ErrorCode.CONFLICT, {
        message: 'A payment for this subscription is already in progress',
      });
    }
    const kind =
      open?.kind === SubscriptionInvoiceKind.REACTIVATION
        ? SubscriptionInvoiceKind.REACTIVATION
        : SubscriptionInvoiceKind.INITIAL;
    await this.voidIdleOpenInvoices(
      current.id,
      'Superseded by a new plan quote',
    );

    const now = new Date();
    const endsAt = computeNextPeriodEnd(now, newPlan);
    // Still unpaid? A first payment that landed meanwhile has activated it, or
    // is held.
    const written = await this.patchUnlessHeld(
      tenantId,
      current,
      {
        plan: { id: newPlan.id } as SubscriptionPlan,
        starts_at: now,
        ends_at: endsAt,
      },
      { status: true },
    );
    if (!written) throw this.changedMeanwhile();

    const currency = await this.platformSettings.getTyped<string>(
      SettingKey.DEFAULT_CURRENCY,
    );
    // A first invoice stays a first invoice: the trial's metered overage (D3) is
    // priced again against the NEW plan, or changing plan would drop it.
    const quote =
      this.trialUsage && kind === SubscriptionInvoiceKind.INITIAL
        ? await this.trialUsage.quote(tenantId, newPlan, now)
        : null;
    const invoice = await this.billing.generateInvoice(
      tenantId,
      current.id,
      quote ? fromMinor(quote.totalMinor) : Number(newPlan.price),
      now,
      endsAt,
      currency,
      InvoiceStatus.OPEN,
      {
        kind,
        targetPlanId: newPlan.id,
        provider: this.billing.providerName,
      },
    );
    if (quote) {
      await insertInvoiceLines(this.subscriptions.manager, invoice, quote);
    }
    this.access.invalidate(tenantId);
    const view = await this.withBilling(
      this.view(await this.loadWithPlan(tenantId, current.id)),
    );
    return { ...view, mode: 'checkout', invoiceId: invoice.id };
  }

  /** A free plan takes effect at once: there is nothing to charge. */
  private async switchToFreePlan(
    tenantId: string,
    current: Subscription,
    newPlan: SubscriptionPlan,
  ): Promise<ChangePlanResult> {
    const now = new Date();
    // GAP-02: voiding the open invoices below would also erase an unpaid RENEWAL
    // for a term the clinic is already using (PAST_DUE / grace). It must pay it,
    // or cancel — not escape it by moving to a zero-price plan.
    if (await this.billing.hasOverdueRenewalInvoice(current.id, now)) {
      throw new AppError(ErrorCode.CONFLICT, {
        message:
          'An unpaid renewal invoice is outstanding — pay it or cancel the subscription before switching plans',
      });
    }
    await this.billing.voidOpenInvoices(
      current.id,
      'Superseded by a plan change',
    );
    // Only from the plan and status read: a paid upgrade that settled meanwhile
    // must not be thrown away for a free plan the clinic picked from stale data.
    const written = await this.patchUnlessHeld(
      tenantId,
      current,
      {
        plan: { id: newPlan.id } as SubscriptionPlan,
        status: SubscriptionStatus.ACTIVE,
        starts_at: now,
        ends_at: computeNextPeriodEnd(now, newPlan),
        pending_plan: null,
        grace_started_at: null,
        grace_expired_at: null,
      },
      { plan: true, status: true },
    );
    if (!written) throw this.changedMeanwhile();
    this.access.invalidate(tenantId);

    const view = await this.withBilling(
      this.view(await this.loadWithPlan(tenantId, current.id)),
    );
    this.emitter.emit(
      SubscriptionPlanChangedEvent.eventName,
      new SubscriptionPlanChangedEvent(tenantId, current.id, newPlan.id),
    );
    return { ...view, mode: 'switched' };
  }

  // ───────────────────────────── Reactivation ────────────────────────────── //

  /**
   * ACTIVE with auto-renew off (cancel at period end): turning auto-renew back
   * on. The running period is already paid — the same rule as a CANCELLED
   * subscription resumed inside its period — so nothing is charged and no
   * invoice is issued; the renewal job bills the next period once it is due,
   * exactly as for any auto-renewing subscription (`UQ_sub_invoice_period`
   * keeps that to one invoice). A scheduled downgrade is kept: that renewal
   * bills it.
   *
   * Guarded UPDATE, so a double click (or two tabs) resumes it once; the loser,
   * like a subscription that never stopped renewing, gets the old 409.
   */
  private async resumeAutoRenew(
    tenantId: string,
    subscription: Subscription,
  ): Promise<SubscriptionView> {
    const res = subscription.auto_renew
      ? { affected: 0 }
      : await this.subscriptions
          .createQueryBuilder()
          .update(Subscription)
          .set({ auto_renew: true })
          .where('id = :id AND auto_renew = false AND status = :active', {
            id: subscription.id,
            active: SubscriptionStatus.ACTIVE,
          })
          .execute();
    if (!res.affected) {
      throw new AppError(ErrorCode.CONFLICT, {
        message: 'Subscription is already active',
      });
    }
    subscription.auto_renew = true;
    this.access.invalidate(tenantId);
    this.emitter.emit(
      SubscriptionReactivatedEvent.eventName,
      new SubscriptionReactivatedEvent(tenantId, subscription.id),
    );
    return this.withBilling(
      this.view(await this.loadWithPlan(tenantId, subscription.id)),
    );
  }

  /** Legacy behaviour: straight back to ACTIVE, with a fresh period if it had lapsed. */
  private async reactivateImmediately(
    tenantId: string,
    subscription: Subscription,
  ): Promise<SubscriptionView> {
    await this.requirePlanFit().assertActivatable(tenantId, subscription.plan);
    subscription.status = SubscriptionStatus.ACTIVE;
    subscription.auto_renew = true;
    if (subscription.ends_at < new Date()) {
      subscription.starts_at = new Date();
      subscription.ends_at = computeNextPeriodEnd(
        subscription.starts_at,
        subscription.plan,
      );
    }
    await this.subscriptions.save(subscription);
    this.access.invalidate(tenantId);

    this.emitter.emit(
      SubscriptionReactivatedEvent.eventName,
      new SubscriptionReactivatedEvent(tenantId, subscription.id),
    );
    return this.withBilling(this.view(subscription));
  }

  /**
   * D2 for a returning clinic. A period that is still paid resumes at once; a
   * lapsed one must be paid for again — through a REACTIVATION invoice — before
   * the subscription is ACTIVE.
   */
  private async reactivateWithPayment(
    tenantId: string,
    subscription: Subscription,
  ): Promise<SubscriptionView> {
    const status = subscription.status;
    if (
      status === SubscriptionStatus.SUSPENDED ||
      status === SubscriptionStatus.TRIAL
    ) {
      throw new AppError(ErrorCode.CONFLICT, {
        message:
          status === SubscriptionStatus.SUSPENDED
            ? 'This subscription is suspended — contact support'
            : 'A trial is not reactivated — choose a plan instead',
      });
    }
    const reload = async () =>
      this.withBilling(
        this.view(await this.loadWithPlan(tenantId, subscription.id)),
      );

    // Already waiting on its first payment: hand the same invoice back.
    if (status === SubscriptionStatus.PENDING_PAYMENT) return reload();

    const now = new Date();
    // "Period still paid" must be PROVEN by a PAID invoice covering `ends_at`.
    // A never-paid subscription keeps its provisional dates after a cancel, so
    // the dates alone would hand out a free period (subscribe -> cancel ->
    // reactivate). A refunded invoice does not count either.
    if (
      status === SubscriptionStatus.CANCELLED &&
      subscription.ends_at > now &&
      (await this.hasPaidInvoiceCovering(subscription))
    ) {
      // The period was already paid for — nothing to charge, simply resume.
      // No payment follows, so the gate is here.
      await this.requirePlanFit().assertActivatable(
        tenantId,
        subscription.plan,
      );
      const written = await this.patch(
        subscription,
        { status: SubscriptionStatus.ACTIVE, auto_renew: true },
        { status: true },
      );
      if (!written) throw this.changedMeanwhile();
      this.access.invalidate(tenantId);
      this.emitter.emit(
        SubscriptionReactivatedEvent.eventName,
        new SubscriptionReactivatedEvent(tenantId, subscription.id),
      );
      return reload();
    }

    // Lapsed (cancelled past its end, PAST_DUE, GRACE_EXPIRED).
    const open = await this.billing.findOpenInvoice(subscription.id);
    const isGrace =
      status === SubscriptionStatus.PAST_DUE ||
      status === SubscriptionStatus.GRACE_EXPIRED;
    if (open && isGrace) {
      // The renewal invoice is already waiting: paying it is the way back.
      // Only the flag: that very payment may be settling right now.
      await this.patch(subscription, { auto_renew: true });
      return reload();
    }
    if (open) {
      if (this.billing.isPaymentInFlight(open)) {
        throw new AppError(ErrorCode.CONFLICT, {
          message: 'A payment for this subscription is already in progress',
        });
      }
      await this.voidIdleOpenInvoices(
        subscription.id,
        'Superseded by a reactivation',
      );
    }

    const plan = subscription.plan;
    const endsAt = computeNextPeriodEnd(now, plan);
    const currency = await this.platformSettings.getTyped<string>(
      SettingKey.DEFAULT_CURRENCY,
    );
    await this.billing.generateInvoice(
      tenantId,
      subscription.id,
      Number(plan.price),
      now,
      endsAt,
      currency,
      InvoiceStatus.OPEN,
      {
        kind: SubscriptionInvoiceKind.REACTIVATION,
        targetPlanId: plan.id,
        provider: this.billing.providerName,
      },
    );
    // Not usable until paid when it was CANCELLED. PAST_DUE/GRACE_EXPIRED keep
    // their status — their grace rules still apply until the payment lands.
    await this.patch(
      subscription,
      status === SubscriptionStatus.CANCELLED
        ? {
            auto_renew: true,
            status: SubscriptionStatus.PENDING_PAYMENT,
            starts_at: now,
            ends_at: endsAt,
          }
        : { auto_renew: true },
      { status: true },
    );
    this.access.invalidate(tenantId);
    return reload();
  }

  // ──────────────────────────── Private helpers ──────────────────────────── //

  /** A PAID (not refunded, not held) invoice whose period reaches the subscription's current `ends_at`. */
  private async hasPaidInvoiceCovering(
    subscription: Subscription,
  ): Promise<boolean> {
    const rows: unknown[] = await this.subscriptions.manager.query(
      `SELECT 1 FROM "subscription_invoices"
        WHERE "subscription_id" = $1::text
          AND "status" = 'PAID'
          AND "held_at" IS NULL
          AND "period_end" >= $2::timestamptz - interval '1 second'
        LIMIT 1`,
      [subscription.id, subscription.ends_at],
    );
    return rows.length > 0;
  }

  private isPaid(plan: SubscriptionPlan): boolean {
    return Number(plan.price) > 0;
  }

  /**
   * `patch`, refused if a payment is held. A held payment does not change the
   * subscription row, so the row's lock is taken first (settlement holds it) and
   * the invoice is read in a statement of its own, after any commit.
   */
  private async patchUnlessHeld(
    tenantId: string,
    subscription: Subscription,
    fields: QueryDeepPartialEntity<Subscription>,
    expect: { status?: boolean; plan?: boolean },
  ): Promise<boolean> {
    return this.subscriptions.manager.transaction(async (manager) => {
      await manager.query(
        'SELECT "id" FROM "subscriptions" WHERE "id" = $1 FOR UPDATE',
        [subscription.id],
      );
      await this.assertNoHeldPayment(tenantId, manager);
      return this.patch(
        subscription,
        fields,
        expect,
        manager.getRepository(Subscription),
      );
    });
  }

  /**
   * Writes ONLY `fields`, and only while the row is still in the state this
   * request read (`expect`). These requests read the subscription unlocked, and
   * `save()` writes back every column that differs from the row as it is NOW —
   * so a settlement or the downgrade sweep that committed in between was undone
   * (a paid renewal rolled back to PAST_DUE, a paid upgrade back to the old plan).
   * FALSE when the row moved on; the caller then refuses instead of guessing.
   */
  private async patch(
    subscription: Subscription,
    fields: QueryDeepPartialEntity<Subscription>,
    expect: { status?: boolean; plan?: boolean; pendingPlan?: boolean } = {},
    repo: Repository<Subscription> = this.subscriptions,
  ): Promise<boolean> {
    const qb = repo
      .createQueryBuilder()
      .update(Subscription)
      .set(fields)
      .where('id = :id', { id: subscription.id });
    if (expect.status) {
      qb.andWhere('status = :expectedStatus', {
        expectedStatus: subscription.status,
      });
    }
    if (expect.plan) {
      qb.andWhere('"planId" = :expectedPlanId', {
        expectedPlanId: subscription.plan.id,
      });
    }
    if (expect.pendingPlan) {
      qb.andWhere('pending_plan_id = :expectedPendingId', {
        expectedPendingId: subscription.pending_plan?.id,
      });
    }
    const res = await qb.execute();
    return !!res.affected;
  }

  /**
   * FIN-S1. Refuses (409) while the subscription's OPEN invoice has a live or
   * unresolved payment. A hosted checkout is first asked about at the provider:
   * a captured one is booked (so the caller sees the subscription changed), a
   * dead one is cleared and no longer blocks.
   */
  private async assertNoLivePaymentOnOpenInvoice(
    subscriptionId: string,
  ): Promise<void> {
    const open = await this.billing.findOpenInvoice(subscriptionId);
    if (!open || !this.billing.isPaymentInFlight(open)) return;

    const hosted = await this.billing.reconcileHostedCheckout(open);
    if (hosted === 'paid') throw this.changedMeanwhile();
    if (hosted === 'cleared' && !this.billing.isPaymentInFlight(open)) return;
    throw new AppError(ErrorCode.CONFLICT, {
      message: 'A payment for this subscription is already in progress',
    });
  }

  /**
   * Voids the subscription's unpaid OPEN invoices, but only the ones nobody is
   * paying: the void is a single conditional UPDATE, so a checkout or charge that
   * started after the caller's in-flight check keeps its invoice. When an invoice
   * survived because of that, the change is refused rather than done around it.
   */
  private async voidIdleOpenInvoices(
    subscriptionId: string,
    reason: string,
  ): Promise<void> {
    await this.billing.voidSupersededOpenInvoices(
      subscriptionId,
      reason,
      'all',
    );
    if (await this.billing.findOpenInvoice(subscriptionId)) {
      throw new AppError(ErrorCode.CONFLICT, {
        message: 'A payment for this subscription is already in progress',
      });
    }
  }

  private changedMeanwhile(): AppError {
    return new AppError(ErrorCode.CONFLICT, {
      message:
        'The subscription changed while this request was processed — refresh and try again',
    });
  }

  /**
   * FIN-004 — a paid plan must NEVER go ACTIVE without a payment. When no provider can
   * take a checkout (`RecurringUnavailableProvider`, the dev stub, or Tap left
   * unconfigured) the "legacy immediate" paths would hand the plan over with an unpaid
   * invoice and the clinic would never be sent to pay. So this refuses in EVERY
   * environment and billing mode.
   *
   * 422 (the code SubscriptionCheckoutService uses for the same condition), NOT 503: the web
   * client treats every 503 as platform maintenance and redirects to /maintenance.
   *
   * The only exceptions are tests (NODE_ENV=test) and an explicit local opt-in,
   * `SUBSCRIPTION_ALLOW_UNPAID_STUB=true`, which is ignored in production.
   */
  private async assertPaidPlanChargeable(
    plan: SubscriptionPlan,
  ): Promise<void> {
    if (!this.isPaid(plan) || this.billing.supportsCheckout) return;
    const env = this.config.get<string>('NODE_ENV') ?? process.env.NODE_ENV;
    if (env === 'test') return;
    if (
      env !== 'production' &&
      String(
        this.config.get<string>('SUBSCRIPTION_ALLOW_UNPAID_STUB') ??
          process.env.SUBSCRIPTION_ALLOW_UNPAID_STUB,
      ) === 'true'
    ) {
      return;
    }
    throw new AppError(ErrorCode.UNPROCESSABLE_ENTITY, {
      message:
        'Online payment is not available right now, so this paid plan cannot be activated. Please contact support.',
    });
  }

  private view(subscription: Subscription): SubscriptionView {
    const graceDurationDays = resolveGraceDays(this.config);
    const effectiveStatus = this.getEffectiveStatus(
      subscription,
      graceDurationDays,
    );
    const isUsable = this.isUsable(subscription, graceDurationDays);

    let accessState: AccessState;
    let graceEndsAt: Date | null = null;
    switch (effectiveStatus) {
      case SubscriptionStatus.CANCELLED:
      case SubscriptionStatus.SUSPENDED:
        accessState = 'terminal';
        break;
      case SubscriptionStatus.PENDING_PAYMENT:
        accessState = 'pending-payment';
        break;
      case SubscriptionStatus.GRACE_EXPIRED:
        accessState = 'grace-expired';
        break;
      case SubscriptionStatus.PAST_DUE:
        accessState = 'expired-in-grace';
        // Counted from ends_at, like the status itself.
        graceEndsAt = graceEndsAtOf(
          graceStartOf(subscription),
          graceDurationDays,
        );
        break;
      default: // ACTIVE / TRIAL
        accessState = 'active';
    }

    return {
      subscription,
      effectiveStatus,
      isUsable,
      accessState,
      graceEndsAt,
    };
  }

  /**
   * Adds what the billing page needs beyond the status: the scheduled downgrade
   * and the one OPEN invoice there is to pay (an indexed lookup — the open-invoice
   * unique index makes it at most one row).
   */
  private async withBilling(view: SubscriptionView): Promise<SubscriptionView> {
    const open: SubscriptionInvoice | null = await this.billing.findOpenInvoice(
      view.subscription.id,
    );
    return {
      ...view,
      pendingPlan: view.subscription.pending_plan ?? null,
      openInvoice: open
        ? {
            id: open.id,
            kind: open.kind ?? null,
            amount: open.amount,
            currency: open.currency,
          }
        : null,
    };
  }

  private async getActivePlan(planId: string): Promise<SubscriptionPlan> {
    const plan = await this.plans.findOne({ where: { id: planId } });
    if (!plan) {
      throw new AppError(ErrorCode.NOT_FOUND, { message: 'Plan not found' });
    }
    if (!plan.is_active || plan.is_custom || !isSelfSubscribablePlan(plan)) {
      throw new AppError(ErrorCode.UNPROCESSABLE_ENTITY, {
        message: 'This plan is not available for subscription',
      });
    }
    return plan;
  }

  /** GAP-02: one refusal for every clinic-driven path a platform suspension must block. */
  private assertNotSuspended(subscription: Subscription): void {
    if (subscription.status === SubscriptionStatus.SUSPENDED) {
      throw new AppError(ErrorCode.CONFLICT, {
        message: 'This subscription is suspended — contact support',
      });
    }
  }

  private async getActiveSubscription(tenantId: string): Promise<Subscription> {
    const subscription = await this.subscriptions.findOne({
      where: {
        tenant: { id: tenantId },
        status: Not(SubscriptionStatus.CANCELLED),
        deleted_at: IsNull(),
      },
      relations: { plan: true, pending_plan: true },
      order: { created_at: 'DESC' },
    });
    if (!subscription || (await this.closeIfEnded(tenantId, subscription))) {
      throw new AppError(ErrorCode.NOT_FOUND, {
        message: 'No active subscription found for this tenant',
      });
    }
    return subscription;
  }

  private async loadWithPlan(
    tenantId: string,
    id: string,
  ): Promise<Subscription> {
    const subscription = await this.subscriptions.findOne({
      where: { id, tenant: { id: tenantId } },
      relations: { plan: true, pending_plan: true },
    });
    if (!subscription) {
      throw new AppError(ErrorCode.NOT_FOUND, {
        message: 'Subscription not found',
      });
    }
    return subscription;
  }

  /** Resolves `property`'s join-column database name from entity metadata —
   *  no entity exposes a relation's FK as a plain property (research.md
   *  R-11); the proven `DashboardSummaryService.fk()` pattern. */
  private fk(repo: Repository<Subscription>, property: string): string {
    const relation = repo.metadata.findRelationWithPropertyPath(property);
    const column = relation?.joinColumns[0]?.databaseName;
    if (!column) {
      throw new Error(`${repo.metadata.name}.${property} has no join column`);
    }
    return column;
  }
}
