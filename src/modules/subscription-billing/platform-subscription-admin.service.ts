import { Injectable } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, EntityManager, Repository } from 'typeorm';
import type { QueryDeepPartialEntity } from 'typeorm/query-builder/QueryPartialEntity';

import { AppError, ErrorCode } from '../../common/errors';
import { Subscription } from '../../entities/SaaS-Core/Subscription';
import { SubscriptionPlan } from '../../entities/SaaS-Core/SubscriptionPlan';
import { Tenant } from '../../entities/SaaS-Core/Tenant';
import { SubscriptionStatus, TenantApprovalStatus } from '../../entities/enums';
import {
  SubscriptionActivatedEvent,
  SubscriptionPlanChangedEvent,
  SubscriptionReactivatedEvent,
} from '../../events/subscription.events';
import {
  PLATFORM_ADMIN_AUDIT_ACTION,
  PlatformAdminAuditService,
  type PlatformAdminAuditAction,
} from '../platform/platform-admin-audit.service';
import { AccessControlService } from './access-control.service';
import {
  ADMIN_ACTION_REFUSAL,
  allowedAdminActions,
  type AdminSubscriptionAction,
  type AdminSubscriptionActions,
} from './admin-subscription-actions';
import { BillingService } from './billing.service';
import type { ClinicAccessState } from './clinic-access-state';
import {
  AdminAssignSubscriptionDto,
  AdminCancelSubscriptionDto,
  AdminChangePlanDto,
  AdminExtendTrialDto,
  AdminReasonDto,
  AdminRenewSubscriptionDto,
} from './dto/admin-subscription.dto';
import { computeNextPeriodEnd } from './subscription-period.util';
import { endedForGood } from './subscription-status';
import { SubscriptionService } from './subscription.service';
import { assertPlanFits } from './plan-fit';
import { TenantTrialService } from './tenant-trial.service';
import { releaseUnsentWindowMessages } from './trial-window-ledger';

const DAY_MS = 86_400_000;

/** One clinic's subscription as the super-admin console shows it. */
export interface AdminSubscriptionOverview {
  tenant: {
    id: string;
    name: string;
    approvalStatus: TenantApprovalStatus;
    isActive: boolean;
  };
  /** The clinic's access verdict (the same one its own app is driven by). */
  accessState: ClinicAccessState;
  /** The clinic's latest subscription of any status; null if it never had one. */
  subscription: {
    id: string;
    status: SubscriptionStatus;
    effectiveStatus: SubscriptionStatus;
    startsAt: Date;
    endsAt: Date;
    autoRenew: boolean;
    graceEndsAt: Date | null;
    isUsable: boolean;
    plan: { id: string; name: string; price: string };
    pendingPlan: { id: string; name: string } | null;
    openInvoice: { id: string; amount: string; currency: string } | null;
  } | null;
  /** The clinic's own free-trial window; null if it never had one. */
  trial: { startedAt: Date; endsAt: Date; running: boolean } | null;
  /** What may be done right now — the console renders exactly these. */
  actions: AdminSubscriptionActions;
}

const iso = (d: Date | null | undefined): string | null =>
  d ? new Date(d).toISOString() : null;

/**
 * The super admin's hand on a clinic's subscription and trial (subscription
 * audit 2026-11-11, SUB-07): assign a plan the clinic paid for outside the
 * system, change its plan, renew/extend it, suspend, cancel, and extend the free
 * trial. Until now none of this existed — every `create / changePlan / cancel /
 * reactivate` was reachable only from the clinic's own session.
 *
 * Rules that make these actions safe:
 *  - NO MONEY MOVES and no invoice is invented. A grant is not revenue (the
 *    finance reports sum PAID invoices), and an assigned subscription does not
 *    auto-renew by default, so nothing ever tries to bill a card the clinic
 *    never gave. The audit row is the record of the grant.
 *  - What may be done is ONE table ({@link allowedAdminActions}), used here to
 *    refuse AND by the overview to render the console's buttons.
 *  - Every write is guarded by the row's current state and, except the cancel
 *    (which reuses the clinic's own `SubscriptionService.cancel`, so its
 *    invoice/payment-in-flight rules cannot drift), the change and its audit
 *    row commit in ONE transaction — a grant without its record cannot exist.
 *  - A reason is mandatory and is stored with the audit row.
 *  - The access cache is invalidated after every change, so the clinic sees the
 *    new state at once, not at the next TTL.
 */
@Injectable()
export class PlatformSubscriptionAdminService {
  constructor(
    private readonly dataSource: DataSource,
    @InjectRepository(SubscriptionPlan)
    private readonly plans: Repository<SubscriptionPlan>,
    private readonly subscriptions: SubscriptionService,
    private readonly billing: BillingService,
    private readonly access: AccessControlService,
    private readonly tenantTrial: TenantTrialService,
    private readonly audit: PlatformAdminAuditService,
    private readonly emitter: EventEmitter2,
  ) {}

  // ─────────────────────────────── Read ──────────────────────────────────── //

  async getOverview(tenantId: string): Promise<AdminSubscriptionOverview> {
    const tenant = await this.loadTenant(this.dataSource, tenantId);
    const [accessState, window, view] = await Promise.all([
      this.subscriptions.getAccessState(tenantId),
      this.tenantTrial.getWindow(tenantId),
      this.subscriptions.getCurrent(tenantId).catch((err: unknown) => {
        if (err instanceof AppError && err.code === ErrorCode.NOT_FOUND) {
          return null;
        }
        throw err;
      }),
    ]);

    const sub = view?.subscription ?? null;
    const live =
      sub &&
      sub.status !== SubscriptionStatus.CANCELLED &&
      view?.effectiveStatus !== SubscriptionStatus.CANCELLED
        ? { status: sub.status }
        : null;

    return {
      tenant: {
        id: tenant.id,
        name: tenant.name,
        approvalStatus: tenant.approval_status,
        isActive: tenant.is_active,
      },
      accessState,
      subscription:
        view && sub
          ? {
              id: sub.id,
              status: sub.status,
              effectiveStatus: view.effectiveStatus,
              startsAt: sub.starts_at,
              endsAt: sub.ends_at,
              autoRenew: sub.auto_renew,
              graceEndsAt: view.graceEndsAt,
              isUsable: view.isUsable,
              plan: {
                id: sub.plan.id,
                name: sub.plan.name,
                price: String(sub.plan.price),
              },
              pendingPlan: view.pendingPlan
                ? { id: view.pendingPlan.id, name: view.pendingPlan.name }
                : null,
              openInvoice: view.openInvoice
                ? {
                    id: view.openInvoice.id,
                    amount: String(view.openInvoice.amount),
                    currency: view.openInvoice.currency,
                  }
                : null,
            }
          : null,
      trial: window
        ? {
            startedAt: window.startedAt,
            endsAt: window.endsAt,
            running: window.endsAt.getTime() > Date.now(),
          }
        : null,
      actions: allowedAdminActions({
        tenantApproved:
          tenant.approval_status === TenantApprovalStatus.APPROVED,
        tenantActive: tenant.is_active,
        live,
      }),
    };
  }

  // ────────────────────────────── Actions ────────────────────────────────── //

  /**
   * Gives a clinic that has no subscription a plan it paid for outside the
   * system (or is owed). ACTIVE at once, for `periodDays` or one cycle of the
   * plan, without an invoice, and it closes a running free trial the same way a
   * purchase does (decision A5) so the plan's limits apply from now.
   */
  async assign(
    tenantId: string,
    dto: AdminAssignSubscriptionDto,
    actorId: string | undefined,
  ): Promise<AdminSubscriptionOverview> {
    const plan = await this.getActivePlan(dto.planId);

    const created = await this.dataSource.transaction(async (manager) => {
      const tenant = await this.loadTenant(manager, tenantId);
      if (
        tenant.approval_status !== TenantApprovalStatus.APPROVED ||
        !tenant.is_active
      ) {
        throw this.refused('assign');
      }
      const live = await this.lockLive(manager, tenantId);
      this.assertAllowed('assign', tenant, live);
      await this.assertFitsUnderLock(manager, tenantId, plan);

      const now = new Date();
      const endsAt = dto.periodDays
        ? new Date(now.getTime() + dto.periodDays * DAY_MS)
        : computeNextPeriodEnd(now, plan);
      const repo = manager.getRepository(Subscription);
      const saved = await repo.save(
        repo.create({
          tenant: { id: tenantId } as Tenant,
          plan: { id: plan.id } as SubscriptionPlan,
          status: SubscriptionStatus.ACTIVE,
          starts_at: now,
          ends_at: endsAt,
          auto_renew: dto.autoRenew ?? false,
        }),
      );
      const trialClosed = await this.tenantTrial.closeOnActivation(
        manager,
        tenantId,
      );
      await this.record(manager, {
        action: PLATFORM_ADMIN_AUDIT_ACTION.SUBSCRIPTION_ADMIN_ASSIGN,
        actorId,
        tenantId,
        entityId: saved.id,
        before: null,
        after: {
          planId: plan.id,
          planName: plan.name,
          status: SubscriptionStatus.ACTIVE,
          startsAt: iso(now),
          endsAt: iso(endsAt),
          autoRenew: dto.autoRenew ?? false,
          trialClosed,
          reason: dto.reason,
        },
      });
      return saved;
    });

    this.access.invalidate(tenantId);
    this.emitter.emit(
      SubscriptionActivatedEvent.eventName,
      new SubscriptionActivatedEvent(tenantId, created.id, plan.id),
    );
    return this.getOverview(tenantId);
  }

  /**
   * Switches the plan at once, free of charge, keeping the current term (nothing
   * is prorated, exactly as the clinic's own plan change). A scheduled downgrade
   * is dropped — the admin's choice replaces it — and an unpaid renewal invoice
   * priced for the OLD plan is voided so the clinic is never billed for it.
   */
  async changePlan(
    tenantId: string,
    dto: AdminChangePlanDto,
    actorId: string | undefined,
  ): Promise<AdminSubscriptionOverview> {
    const newPlan = await this.getActivePlan(dto.planId);
    const seen = await this.requireLive(tenantId, 'changePlan');
    if (seen.plan.id === newPlan.id) {
      throw new AppError(ErrorCode.CONFLICT, {
        message: 'The subscription is already on this plan',
      });
    }
    // SUB-17: same fit rule as the clinic's own change, checked BEFORE the invoice
    // is voided so a refusal leaves everything untouched.
    await assertPlanFits(this.dataSource, tenantId, newPlan);
    await this.clearIdleInvoices(seen.id, 'Plan changed by the platform');

    await this.dataSource.transaction(async (manager) => {
      const tenant = await this.loadTenant(manager, tenantId);
      const row = await this.lockLive(manager, tenantId);
      this.assertAllowed('changePlan', tenant, row);
      this.assertSame(row, seen);
      await this.assertFitsUnderLock(manager, tenantId, newPlan);
      await this.guardedPatch(manager, row!, {
        plan: { id: newPlan.id } as SubscriptionPlan,
        pending_plan: null,
      });
      await this.record(manager, {
        action: PLATFORM_ADMIN_AUDIT_ACTION.SUBSCRIPTION_ADMIN_CHANGE_PLAN,
        actorId,
        tenantId,
        entityId: row!.id,
        before: { planId: row!.plan.id, planName: row!.plan.name },
        after: {
          planId: newPlan.id,
          planName: newPlan.name,
          endsAt: iso(row!.ends_at),
          reason: dto.reason,
        },
      });
    });

    this.access.invalidate(tenantId);
    this.emitter.emit(
      SubscriptionPlanChangedEvent.eventName,
      new SubscriptionPlanChangedEvent(tenantId, seen.id, newPlan.id),
    );
    return this.getOverview(tenantId);
  }

  /**
   * Extends the term. A subscription still running gets time added at its END
   * (the clinic loses nothing it paid for); one that is overdue, lapsed or
   * waiting for a payment made elsewhere gets a fresh term from now, ACTIVE, with
   * its grace markers cleared. A payment-less PENDING_PAYMENT one is activated
   * and closes a running trial, like a purchase would.
   */
  async renew(
    tenantId: string,
    dto: AdminRenewSubscriptionDto,
    actorId: string | undefined,
  ): Promise<AdminSubscriptionOverview> {
    const seen = await this.requireLive(tenantId, 'renew');
    // Renewing a subscription that grants no access ACTIVATES its plan, so it
    // must fit — checked before any invoice is voided. Extending one already in
    // force changes no limit.
    const activates = !this.subscriptions.isUsable(seen);
    if (activates) await assertPlanFits(this.dataSource, tenantId, seen.plan);
    await this.clearIdleInvoices(seen.id, 'Renewed by the platform');

    const outcome = await this.dataSource.transaction(async (manager) => {
      const tenant = await this.loadTenant(manager, tenantId);
      const row = await this.lockLive(manager, tenantId);
      this.assertAllowed('renew', tenant, row);
      this.assertSame(row, seen);
      const current = row!;
      if (activates) {
        await this.assertFitsUnderLock(manager, tenantId, current.plan);
      }

      const now = new Date();
      const running =
        current.status === SubscriptionStatus.ACTIVE && current.ends_at > now;
      const base = running ? current.ends_at : now;
      const endsAt = dto.periodDays
        ? new Date(base.getTime() + dto.periodDays * DAY_MS)
        : computeNextPeriodEnd(base, current.plan);

      await this.guardedPatch(manager, current, {
        status: SubscriptionStatus.ACTIVE,
        ends_at: endsAt,
        grace_started_at: null,
        grace_expired_at: null,
        ...(running ? {} : { starts_at: now }),
      });
      const wasPending = current.status === SubscriptionStatus.PENDING_PAYMENT;
      const trialClosed = wasPending
        ? await this.tenantTrial.closeOnActivation(manager, tenantId)
        : false;
      await this.record(manager, {
        action: PLATFORM_ADMIN_AUDIT_ACTION.SUBSCRIPTION_ADMIN_RENEW,
        actorId,
        tenantId,
        entityId: current.id,
        before: { status: current.status, endsAt: iso(current.ends_at) },
        after: {
          status: SubscriptionStatus.ACTIVE,
          endsAt: iso(endsAt),
          freshTerm: !running,
          trialClosed,
          reason: dto.reason,
        },
      });
      return { id: current.id, running, wasPending };
    });

    this.access.invalidate(tenantId);
    if (outcome.wasPending) {
      this.emitter.emit(
        SubscriptionActivatedEvent.eventName,
        new SubscriptionActivatedEvent(tenantId, outcome.id, seen.plan.id),
      );
    } else if (!outcome.running) {
      this.emitter.emit(
        SubscriptionReactivatedEvent.eventName,
        new SubscriptionReactivatedEvent(tenantId, outcome.id),
      );
    }
    return this.getOverview(tenantId);
  }

  /**
   * Cancels through the clinic's own cancel path, so voiding unpaid invoices,
   * the payment-in-flight refusal and the cancelled event are the SAME rules —
   * the platform cannot cancel a subscription in a way the clinic could not.
   * Only the audit row is written afterwards (best effort: it never undoes a
   * cancellation that has already taken effect).
   */
  async cancel(
    tenantId: string,
    dto: AdminCancelSubscriptionDto,
    actorId: string | undefined,
  ): Promise<AdminSubscriptionOverview> {
    const seen = await this.requireLive(tenantId, 'cancel');
    const atPeriodEnd = dto.cancelAtPeriodEnd ?? false;
    await this.subscriptions.cancel(tenantId, {
      cancelAtPeriodEnd: atPeriodEnd,
    });
    await this.audit.record({
      action: PLATFORM_ADMIN_AUDIT_ACTION.SUBSCRIPTION_ADMIN_CANCEL,
      userId: actorId,
      tenantId,
      entityType: 'subscription',
      entityId: seen.id,
      before: { status: seen.status, autoRenew: seen.auto_renew },
      after: { cancelAtPeriodEnd: atPeriodEnd, reason: dto.reason },
    });
    return this.getOverview(tenantId);
  }

  /** Blocks the clinic's access without ending the subscription (no refund, no invoice change). */
  async suspend(
    tenantId: string,
    dto: AdminReasonDto,
    actorId: string | undefined,
  ): Promise<AdminSubscriptionOverview> {
    await this.requireLive(tenantId, 'suspend');
    await this.dataSource.transaction(async (manager) => {
      const tenant = await this.loadTenant(manager, tenantId);
      const row = await this.lockLive(manager, tenantId);
      this.assertAllowed('suspend', tenant, row);
      await this.guardedPatch(manager, row!, {
        status: SubscriptionStatus.SUSPENDED,
      });
      await this.record(manager, {
        action: PLATFORM_ADMIN_AUDIT_ACTION.SUBSCRIPTION_ADMIN_SUSPEND,
        actorId,
        tenantId,
        entityId: row!.id,
        before: { status: row!.status, endsAt: iso(row!.ends_at) },
        after: { status: SubscriptionStatus.SUSPENDED, reason: dto.reason },
      });
    });
    this.access.invalidate(tenantId);
    return this.getOverview(tenantId);
  }

  /**
   * Lifts a suspension. The subscription returns to ACTIVE and its own dates
   * decide the rest (a term that ran out meanwhile reads as overdue / lapsed,
   * exactly as if it had never been suspended) — the pause does not add time.
   */
  async unsuspend(
    tenantId: string,
    dto: AdminReasonDto,
    actorId: string | undefined,
  ): Promise<AdminSubscriptionOverview> {
    await this.requireLive(tenantId, 'unsuspend');
    await this.dataSource.transaction(async (manager) => {
      const tenant = await this.loadTenant(manager, tenantId);
      const row = await this.lockLive(manager, tenantId);
      this.assertAllowed('unsuspend', tenant, row);
      // Only if lifting the suspension puts the plan back in force: a term that
      // ran out meanwhile stays lapsed and is gated when it is paid again.
      const restored = Object.assign(new Subscription(), row, {
        status: SubscriptionStatus.ACTIVE,
      });
      if (this.subscriptions.isUsable(restored)) {
        await this.assertFitsUnderLock(manager, tenantId, row!.plan);
      }
      await this.guardedPatch(manager, row!, {
        status: SubscriptionStatus.ACTIVE,
      });
      await this.record(manager, {
        action: PLATFORM_ADMIN_AUDIT_ACTION.SUBSCRIPTION_ADMIN_UNSUSPEND,
        actorId,
        tenantId,
        entityId: row!.id,
        before: { status: SubscriptionStatus.SUSPENDED },
        after: {
          status: SubscriptionStatus.ACTIVE,
          endsAt: iso(row!.ends_at),
          reason: dto.reason,
        },
      });
    });
    this.access.invalidate(tenantId);
    return this.getOverview(tenantId);
  }

  /**
   * Adds days to the clinic's FREE trial (or reopens one that ended, or gives a
   * clinic that never had one a window starting now). Only for a clinic with no
   * subscription: with one, the running window would outrank the plan's limits.
   * The trial's start and its usage are never touched (decision D3), and its
   * undelivered reminders are re-pointed at the new end (see
   * `releaseUnsentWindowMessages`).
   */
  async extendTrial(
    tenantId: string,
    dto: AdminExtendTrialDto,
    actorId: string | undefined,
  ): Promise<AdminSubscriptionOverview> {
    await this.dataSource.transaction(async (manager) => {
      const tenant = await this.loadTenant(manager, tenantId);
      const live = await this.lockLive(manager, tenantId);
      this.assertAllowed('extendTrial', tenant, live);

      const window = await this.tenantTrial.extend(manager, tenantId, dto.days);
      if (!window) throw this.tenantNotFound();
      const released = await releaseUnsentWindowMessages(manager, tenantId);
      await this.record(manager, {
        action: PLATFORM_ADMIN_AUDIT_ACTION.TRIAL_ADMIN_EXTEND,
        actorId,
        tenantId,
        entityId: tenantId,
        entityType: 'tenant',
        before: { trialEndsAt: iso(window.previousEndsAt) },
        after: {
          trialStartedAt: iso(window.startedAt),
          trialEndsAt: iso(window.endsAt),
          days: dto.days,
          grantedNewWindow: window.granted,
          releasedMessages: released,
          reason: dto.reason,
        },
      });
    });
    this.access.invalidate(tenantId);
    return this.getOverview(tenantId);
  }

  // ───────────────────────────── Internals ───────────────────────────────── //

  private async loadTenant(
    runner: EntityManager | DataSource,
    tenantId: string,
  ): Promise<{
    id: string;
    name: string;
    approval_status: TenantApprovalStatus;
    is_active: boolean;
  }> {
    const rows: {
      id: string;
      name: string;
      approval_status: TenantApprovalStatus;
      is_active: boolean;
    }[] = await runner.query(
      `SELECT "id", "name", "approval_status", "is_active"
         FROM "tenants" WHERE "id" = $1 AND "deleted_at" IS NULL`,
      [tenantId],
    );
    if (!rows[0]) throw this.tenantNotFound();
    return rows[0];
  }

  private tenantNotFound(): AppError {
    return new AppError(ErrorCode.NOT_FOUND, { message: 'Clinic not found' });
  }

  /**
   * The clinic's live subscription under a row lock, so two admin actions (or an
   * admin action and a payment) on it run one after the other. A row whose term
   * ended for good is closed here and reported as no subscription — the same
   * "it is already CANCELLED" reading every other path takes.
   */
  private async lockLive(
    manager: EntityManager,
    tenantId: string,
  ): Promise<Subscription | null> {
    const ids: { id: string }[] = await manager.query(
      `SELECT "id" FROM "subscriptions"
        WHERE "tenantId" = $1 AND "deleted_at" IS NULL AND "status" <> 'CANCELLED'
        FOR UPDATE`,
      [tenantId],
    );
    if (!ids[0]) return null;
    const row = await manager.getRepository(Subscription).findOne({
      where: { id: ids[0].id },
      relations: { plan: true, pending_plan: true },
    });
    if (!row) return null;
    if (endedForGood(row)) {
      await manager
        .getRepository(Subscription)
        .update({ id: row.id }, { status: SubscriptionStatus.CANCELLED });
      return null;
    }
    return row;
  }

  /** The live subscription (unlocked read) or a refusal — used to refuse BEFORE any invoice is touched. */
  private async requireLive(
    tenantId: string,
    action: AdminSubscriptionAction,
  ): Promise<Subscription> {
    const tenant = await this.loadTenant(this.dataSource, tenantId);
    const row = await this.dataSource.getRepository(Subscription).findOne({
      where: { tenant: { id: tenantId } },
      relations: { plan: true, pending_plan: true },
      order: { created_at: 'DESC' },
    });
    const live =
      row && row.status !== SubscriptionStatus.CANCELLED && !endedForGood(row)
        ? row
        : null;
    if (!live) {
      throw new AppError(ErrorCode.CONFLICT, {
        message:
          'This clinic has no subscription — assign a plan to it instead.',
      });
    }
    this.assertAllowed(action, tenant, live);
    return live;
  }

  private assertAllowed(
    action: AdminSubscriptionAction,
    tenant: { approval_status: TenantApprovalStatus; is_active: boolean },
    live: Subscription | null,
  ): void {
    const actions = allowedAdminActions({
      tenantApproved: tenant.approval_status === TenantApprovalStatus.APPROVED,
      tenantActive: tenant.is_active,
      live: live ? { status: live.status } : null,
    });
    if (!actions[action]) {
      throw !live && action !== 'assign' && action !== 'extendTrial'
        ? new AppError(ErrorCode.CONFLICT, {
            message:
              'This clinic has no subscription — assign a plan to it instead.',
          })
        : this.refused(action);
    }
  }

  /** The row locked in the transaction must still be the one the request first saw. */
  private assertSame(locked: Subscription | null, seen: Subscription): void {
    if (!locked || locked.id !== seen.id) throw this.changedMeanwhile();
  }

  private refused(action: AdminSubscriptionAction): AppError {
    return new AppError(ErrorCode.CONFLICT, {
      message: ADMIN_ACTION_REFUSAL[action],
    });
  }

  private changedMeanwhile(): AppError {
    return new AppError(ErrorCode.CONFLICT, {
      message:
        'The subscription changed while this request was processed — refresh and try again',
    });
  }

  /**
   * Writes ONLY `fields`, and only while the row is still in the status the
   * transaction read — never a whole-entity save that could undo a settlement.
   */
  private async guardedPatch(
    manager: EntityManager,
    row: Subscription,
    fields: QueryDeepPartialEntity<Subscription>,
  ): Promise<void> {
    const res = await manager
      .getRepository(Subscription)
      .createQueryBuilder()
      .update(Subscription)
      .set(fields)
      .where('id = :id AND status = :status', {
        id: row.id,
        status: row.status,
      })
      .execute();
    if (!res.affected) throw this.changedMeanwhile();
  }

  /**
   * Voids the subscription's unpaid OPEN invoices that nobody is paying right
   * now, and refuses when one survives (a payment is in flight): the change
   * would otherwise leave a live charge pointing at an invoice that no longer
   * applies.
   */
  private async clearIdleInvoices(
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

  private async getActivePlan(planId: string): Promise<SubscriptionPlan> {
    const plan = await this.plans.findOne({ where: { id: planId } });
    if (!plan) {
      throw new AppError(ErrorCode.NOT_FOUND, { message: 'Plan not found' });
    }
    if (!plan.is_active) {
      throw new AppError(ErrorCode.UNPROCESSABLE_ENTITY, {
        message: 'This plan is not available for subscription',
      });
    }
    return plan;
  }

  /**
   * A platform action that puts a plan in force is held to the same fit rule as a
   * payment. The tenant row is locked first (the lock every count cap takes), so
   * nothing can be created between this check and the commit. There is no force
   * flag: to place an over-limit clinic, grant it a limit override first.
   */
  private async assertFitsUnderLock(
    manager: EntityManager,
    tenantId: string,
    plan: SubscriptionPlan,
  ): Promise<void> {
    await manager.query(
      'SELECT "id" FROM "tenants" WHERE "id" = $1 FOR NO KEY UPDATE',
      [tenantId],
    );
    await assertPlanFits(manager, tenantId, plan);
  }

  /** The audit row, committed with the change it describes (a failure rolls the change back). */
  private record(
    manager: EntityManager,
    input: {
      action: PlatformAdminAuditAction;
      actorId: string | undefined;
      tenantId: string;
      entityId: string;
      entityType?: string;
      before: Record<string, unknown> | null;
      after: Record<string, unknown>;
    },
  ): Promise<void> {
    return this.audit.record(
      {
        action: input.action,
        userId: input.actorId,
        tenantId: input.tenantId,
        entityType: input.entityType ?? 'subscription',
        entityId: input.entityId,
        before: input.before,
        after: input.after,
      },
      manager,
    );
  }
}
