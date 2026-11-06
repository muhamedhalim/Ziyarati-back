import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { EntityManager, IsNull, Not, Repository } from 'typeorm';

import { Subscription } from '../../entities/SaaS-Core/Subscription';
import { SubscriptionUsage } from '../../entities/SaaS-Core/SubscriptionUsage';
import { Tenant } from '../../entities/SaaS-Core/Tenant';
import { User } from '../../entities/Auth&RBAC/User';
import { SubscriptionStatus } from '../../entities/enums';
import { AppError, ErrorCode } from '../../common/errors';
import { AccessControlService } from './access-control.service';
import { TenantUsageLimitOverrideService } from './tenant-usage-limit-override.service';
import { TenantEntitlementLedgerService } from './tenant-entitlement-ledger.service';
import { TenantMetricCreditsService } from './tenant-metric-credits.service';
import { SystemSettingService } from '../platform/system-setting.service';
import { SettingKey } from '../platform/settings.registry';
import {
  COUNT_LIMIT_FEATURE,
  ENFORCED_RESOURCE_LIMITS,
  RESOURCE_LIMIT_FEATURE,
  featuresForMetric,
} from './feature-registry';
import {
  COUNT_LIMIT,
  CountLimitColumn,
  RESOURCE_LIMIT_MAP,
  ResourceMetric,
  USAGE_METRIC_MAP,
  UnifiedUsageLine,
  UsageMetric,
  currentPeriodMonth,
} from './usage-metric';

/**
 * Which mechanism admitted an `incrementIfWithinLimit` call (Phase 1.4,
 * plan §9) — `'plan'` covers every "admitted without touching credits" case
 * (unmetered/free-mode, no plan, unlimited, or genuinely under the plan's
 * allowance); `'credit'` means the plan allowance was exhausted and a
 * prepaid credit funded this unit instead; `'none'` means refused. The
 * caller (ai-execution.service.ts et al.) checks only `=== 'credit'` to
 * decide whether settlement/release must also touch
 * `TenantMetricCreditsService` — the other two values are interchangeable
 * from that call site's perspective.
 */
export type UsageFundedBy = 'plan' | 'credit' | 'none';

/**
 * `CountLimitColumn` (`assertCountWithinLimit`'s column-keyed vocabulary)
 * has exactly the same two members as `RESOURCE_LIMIT_MAP`'s
 * `branches`/`employees` entries — this is that reverse mapping, needed to
 * ask the capacity ledger and override table their METRIC-keyed question
 * from a COLUMN-keyed call site. Not derived programmatically: with only 2
 * entries, a reverse-search over `RESOURCE_LIMIT_MAP` would be more code
 * than the map itself, and the literal values here are still checked
 * against `ResourceMetric` at compile time.
 */
const COLUMN_TO_RESOURCE_METRIC: Record<CountLimitColumn, ResourceMetric> = {
  [COUNT_LIMIT.BRANCHES]: 'branches',
  [COUNT_LIMIT.USERS]: 'employees',
};

<<<<<<< HEAD
=======
/** A count cap, named either by the resource it limits or by its plan column. */
export type CountCap = { resource: ResourceMetric } | { column: CountLimitColumn };

interface ResolvedCountCap {
  limit: number;
  limitColumn: string;
}

>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4
/**
 * Usage tracking per tenant per billing month.
 *
 * Tenant isolation: `subscription_usage` uses a plain `tenant_id` column (no
 * relation), so every query filters `where: { tenant_id: tenantId }`. The
 * `subscription_id` is resolved from the tenant's own subscription — never
 * trusted from input.
 */
@Injectable()
export class UsageService {
  constructor(
    @InjectRepository(Subscription)
    private readonly subscriptions: Repository<Subscription>,
    @InjectRepository(SubscriptionUsage)
    private readonly usage: Repository<SubscriptionUsage>,
    private readonly access: AccessControlService,
    private readonly limitOverrides: TenantUsageLimitOverrideService,
    // Phase 1.3/1.4 (Pricing Catalog plan) — capacity ledger (count-based
    // add-ons) and prepaid credits (metered add-ons). Both already live in
    // this module, so no forwardRef is needed for these two.
    private readonly ledger: TenantEntitlementLedgerService,
    private readonly credits: TenantMetricCreditsService,
    private readonly platformSettings: SystemSettingService,
  ) {}

  /**
   * Atomically increments a usage metric for the tenant's current billing month.
   * Safe under concurrency: an idempotent upsert ensures the row exists, then a
   * single SQL `col = col + :amount` UPDATE performs the increment under a row
   * lock. Intended to be called from other domains (appointments, AI, …).
   */
  async increment(
    tenantId: string,
    metric: UsageMetric,
    amount = 1,
  ): Promise<void> {
    if (amount <= 0) return;
    // Deliberately NOT gated on `isEnforced`. Free mode, a free-access override
    // and a per-feature grant all mean "no PLAN CAP applies" — they never mean
    // "do not record". This used to return early on that branch, so a clinic
    // running on a super-admin grant consumed AI tokens the platform had no
    // record of, and the operator's usage view read zero for exactly the
    // tenants whose consumption nobody was being billed for. `applyDelta`
    // already writes against a subscription-less row when there is no plan, and
    // `incrementIfWithinLimit` already records on this same branch — this makes
    // the two agree.
    await this.applyDelta(this.usage, tenantId, metric, amount, 'add');
  }

  /**
   * FND-034 — releases a reservation taken by `incrementIfWithinLimit` when
   * the operation it was reserved for did not actually happen (e.g. a
   * WhatsApp/AI provider call failed after admission). NOT `increment()`
   * with a negative amount — `increment()` guards `amount <= 0` as a no-op,
   * by design, for its own (always-positive) callers. Clamps at zero
   * (`GREATEST`) so a duplicate/late release can never drive usage negative.
   */
  async release(
    tenantId: string,
    metric: UsageMetric,
    amount = 1,
<<<<<<< HEAD
  ): Promise<void> {
    if (amount <= 0) return;
    await this.applyDelta(this.usage, tenantId, metric, amount, 'subtract');
=======
    fundedBy: UsageFundedBy = 'plan',
  ): Promise<void> {
    if (amount <= 0) return;
    await this.applyDelta(this.usage, tenantId, metric, amount, 'subtract');
    // FIN-011: a reservation that was funded by a prepaid CREDIT also took
    // units out of the credit balance — give them back, or a failed turn burns
    // the tenant's purchased credit.
    if (fundedBy === 'credit') {
      await this.credits.refundReservation(tenantId, metric, amount);
    }
  }

  /**
   * FIN-011 — settle the remainder of a turn that was admitted on prepaid
   * credit. Admission reserves 1 unit; the real cost lands afterwards, so the
   * remainder must also leave the credit balance (clamped at the balance, never
   * negative). Without this a credit-funded turn only ever debited 1 unit.
   */
  async settleCreditRemainder(
    tenantId: string,
    metric: UsageMetric,
    remainder: number,
  ): Promise<void> {
    if (remainder <= 0) return;
    await this.credits.settle(tenantId, metric, remainder);
>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4
  }

  /**
   * FND-034 — atomic check-and-increment. Replaces the `assertWithinLimit`
   * (read) then, later, `increment()` (write) PAIR at a call site: that gap
   * is a check-then-act race — two concurrent callers can both read
   * "under limit" before either has incremented, admitting both. This folds
   * the boundary check into the SAME `UPDATE`'s `WHERE` clause as the
   * increment, so Postgres's own per-row lock is the arbiter: a second
   * concurrent UPDATE against the same row blocks until the first commits,
   * then re-evaluates the WHERE clause against the NEW value.
   *
   * Returns `{applied, used, limit}` rather than throwing — the call site
   * decides how to react (e.g. throw its existing 422, or release/roll back
   * whatever else it was about to do). `used`/`limit` are populated only
   * when `applied` is false (a follow-up read, purely for the error
   * message — not itself part of the atomic decision).
   *
   * Pass `manager` to run inside a caller's own transaction — e.g. so a
   * later rollback (a downstream failure) undoes the increment too. Without
   * one, the increment commits on its own as soon as this call returns; a
   * caller on that path that can't wrap a DB transaction around the rest of
   * its work (e.g. an external provider call) must explicitly call
   * `increment(tenantId, metric, -1)` to release the reservation on failure.
   *
   * Free mode / an active override / an unlimited (null) plan limit are
   * unmetered, exactly like `assertWithinLimit` — always `applied: true`.
   */
  async incrementIfWithinLimit(
    tenantId: string,
    metric: UsageMetric,
    amount = 1,
    manager?: EntityManager,
  ): Promise<{
    applied: boolean;
    used: number;
    limit: number | null;
    fundedBy: UsageFundedBy;
  }> {
    const repo = manager
      ? manager.getRepository(SubscriptionUsage)
      : this.usage;

<<<<<<< HEAD
    if (
      !(await this.access.isEnforced(
        tenantId,
        manager,
        featuresForMetric(metric),
      ))
    ) {
      await this.rawIncrement(repo, tenantId, metric, amount, manager);
      return { applied: true, used: 0, limit: null, fundedBy: 'plan' };
    }

    const subscription = await this.requirePlanOrDeny(
      tenantId,
      metric,
      manager,
    );
    if (!subscription) {
      // Access is allowed but there is genuinely no plan to enforce against
      // (shadow mode, or a grant that landed between the two reads). Record
      // and admit — never invent a cap out of a missing subscription.
=======
    const subscription = await this.enforcedPlan(
      tenantId,
      featuresForMetric(metric),
      `meter:${metric}`,
      manager,
    );
    if (!subscription) {
      // No plan quota applies (free mode, trial, admin grant, feature grant, or
      // a denial that is only being observed in shadow mode). Record and admit
      // — never invent a cap out of a missing subscription. A DENIED tenant
      // never reaches here: `enforcedPlan` threw.
>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4
      await this.rawIncrement(repo, tenantId, metric, amount, manager);
      return { applied: true, used: 0, limit: null, fundedBy: 'plan' };
    }
    const { usageColumn, limitColumn } = USAGE_METRIC_MAP[metric];
    const limitRaw = (subscription.plan as unknown as Record<string, unknown>)[
      limitColumn
    ];
    if (limitRaw === null || limitRaw === undefined) {
      await this.rawIncrement(repo, tenantId, metric, amount, manager);
      return { applied: true, used: 0, limit: null, fundedBy: 'plan' }; // unlimited
    }

    const override = await this.limitOverrides.getActive(
      tenantId,
      metric,
      manager,
    );
    const limit = override
      ? Math.max(Number(limitRaw), Number(override.override_limit))
      : Number(limitRaw);
    const period = currentPeriodMonth();

    // Ensure the (subscription, period) row exists first — same idempotent
    // upsert `increment()` uses. Harmless under concurrency (ON CONFLICT DO
    // NOTHING); the atomic decision happens in the UPDATE below, not here.
    await repo
      .createQueryBuilder()
      .insert()
      .into(SubscriptionUsage)
      .values({
        tenant_id: tenantId,
        subscription_id: subscription.id,
        period_month: period,
        ai_tokens_used: '0',
        whatsapp_messages_used: 0,
        appointments_used: 0,
        campaigns_used: 0,
      })
      .orIgnore()
      .execute();

    const result = await repo
      .createQueryBuilder()
      .update(SubscriptionUsage)
      .set({
        [usageColumn]: () => `"${usageColumn}" + :amount`,
        updated_at: () => 'now()',
      })
      .where(
        `subscription_id = :sid AND period_month = :pm AND "${usageColumn}" + :amount <= :limit`,
        { sid: subscription.id, pm: period, amount, limit },
      )
      .execute();

    const applied = (result.affected ?? 0) > 0;
    if (applied) return { applied: true, used: 0, limit, fundedBy: 'plan' };

    // Plan allowance exhausted — try a prepaid credit before refusing
    // (plan §9). Same guarded-single-statement discipline as the UPDATE
    // above: `tryDebit` is one atomic UPDATE, no separate read-then-act.
    if (await this.credits.tryDebit(tenantId, metric, amount, manager)) {
      await this.rawIncrement(repo, tenantId, metric, amount, manager);
      return { applied: true, used: 0, limit, fundedBy: 'credit' };
    }

    // Not applied — a fresh read purely to report the current value; no
    // decision is made from it (the UPDATE above already made the decision
    // atomically), so a race between this read and another writer cannot
    // reintroduce the bug — it can only make the reported `used` figure
    // slightly stale by the time the caller logs/returns it.
    const row = await repo.findOne({
      where: { subscription_id: subscription.id, period_month: period },
    });
    const used = row
      ? Number((row as unknown as Record<string, unknown>)[usageColumn])
      : 0;
    return { applied: false, used, limit, fundedBy: 'none' };
  }

  /** Shared increment body, repo-parametrized so `incrementIfWithinLimit` can target a caller's manager. */
  private async rawIncrement(
    repo: Repository<SubscriptionUsage>,
    tenantId: string,
    metric: UsageMetric,
    amount: number,
    manager?: EntityManager,
  ): Promise<void> {
    await this.applyDelta(repo, tenantId, metric, amount, 'add', manager);
  }

  /**
   * The one place a usage counter moves.
   *
   * Records against the tenant's subscription when it has one, and against a
   * subscription-less row for the tenant-month when it does not. That second
   * case is the point: a clinic running on a super-admin feature grant has no
   * plan and therefore no cap, but its consumption still has to be visible —
   * previously these calls simply returned early and the platform recorded
   * nothing at all for those tenants.
   */
  private async applyDelta(
    repo: Repository<SubscriptionUsage>,
    tenantId: string,
    metric: UsageMetric,
    amount: number,
    direction: 'add' | 'subtract',
    manager?: EntityManager,
  ): Promise<void> {
    const subscription = await this.findCurrentSubscription(tenantId, manager);
    const scope = this.scopeOf(tenantId, subscription?.id ?? null);
    const { usageColumn } = USAGE_METRIC_MAP[metric];

    // Idempotent upsert: harmless under concurrency (ON CONFLICT DO NOTHING),
    // and covered by the partial unique index on the subscription-less path.
    await repo
      .createQueryBuilder()
      .insert()
      .into(SubscriptionUsage)
      .values({
        tenant_id: tenantId,
        subscription_id: scope.subscriptionId,
        period_month: scope.period,
        ai_tokens_used: '0',
        whatsapp_messages_used: 0,
        appointments_used: 0,
        campaigns_used: 0,
      })
      .orIgnore()
      .execute();

    const expression =
      direction === 'add'
        ? `"${usageColumn}" + :amount`
        : // Clamp at zero so a duplicate or late release cannot drive a
          // counter negative.
          `GREATEST("${usageColumn}" - :amount, 0)`;

    await repo
      .createQueryBuilder()
      .update(SubscriptionUsage)
      .set({
        [usageColumn]: () => expression,
        updated_at: () => 'now()',
      })
      .where(scope.where, scope.params)
      .setParameter('amount', amount)
      .execute();
  }

  /**
   * Identifies the usage row for a tenant-month.
   *
   * Subscribed tenants key on `subscription_id` (the historical unique
   * constraint). Subscription-less tenants key on `(tenant_id, period_month)`
   * with `subscription_id IS NULL`, which the partial unique index keeps to one
   * row — plain `subscription_id = NULL` would never match anything, and the
   * default unique constraint treats NULLs as distinct.
   */
  private scopeOf(
    tenantId: string,
    subscriptionId: string | null,
    periodMonth?: string,
  ): {
    subscriptionId: string | null;
    period: string;
    where: string;
    params: Record<string, unknown>;
  } {
    const period = periodMonth ?? currentPeriodMonth();
    return subscriptionId
      ? {
          subscriptionId,
          period,
          where: 'subscription_id = :sid AND period_month = :pm',
          params: { sid: subscriptionId, pm: period },
        }
      : {
          subscriptionId: null,
          period,
          where:
            'tenant_id = :tid AND period_month = :pm AND subscription_id IS NULL',
          params: { tid: tenantId, pm: period },
        };
  }

  /** TypeORM `findOne` shape matching {@link scopeOf}. */
  private rowFilter(
    tenantId: string,
    subscriptionId: string | null,
    period: string,
  ) {
    return subscriptionId
      ? { subscription_id: subscriptionId, period_month: period }
      : {
          tenant_id: tenantId,
          subscription_id: IsNull(),
          period_month: period,
        };
  }

  /**
   * Throws (422) if incrementing `metric` by `amount` would exceed the plan
   * limit. A null/absent limit means unlimited. Use before `increment()` to
   * enforce a quota.
   *
   * Superseded by `incrementIfWithinLimit` at the 4 call sites that need
   * concurrency-safety (FND-034) — kept here for any read-only/preview use
   * that wants a plain assertion without also mutating usage.
   */
  async assertWithinLimit(
    tenantId: string,
    metric: UsageMetric,
    amount = 1,
  ): Promise<void> {
<<<<<<< HEAD
    // Free platform mode, a free-access override, or a per-feature override
    // grant unmetered access — plan quotas are not enforced against them.
    if (
      !(await this.access.isEnforced(
        tenantId,
        undefined,
        featuresForMetric(metric),
      ))
    ) {
      return;
    }

    const subscription = await this.requirePlanOrDeny(tenantId, metric);
=======
    // Free platform mode, a trial, a free-access override, or a per-feature
    // override grant unmetered access — plan quotas are not enforced against
    // them. A denied tenant throws here.
    const subscription = await this.enforcedPlan(
      tenantId,
      featuresForMetric(metric),
      `meter:${metric}`,
    );
>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4
    if (!subscription) return; // allowed, but no plan to compare against
    const { usageColumn, limitColumn } = USAGE_METRIC_MAP[metric];

    const limitRaw = (subscription.plan as unknown as Record<string, unknown>)[
      limitColumn
    ];
    if (limitRaw === null || limitRaw === undefined) return; // unlimited

    // A paid, tenant-specific raise (billing-upgrade workflow) never LOWERS the
    // plan limit — the effective limit is the higher of the two. This is a
    // preview-only assertion (no mutation, no manager) — it deliberately does
    // NOT add prepaid-credit balance the way `incrementIfWithinLimit`'s
    // admission path does, matching the plan's own site-by-site formula table.
    const override = await this.limitOverrides.getActive(tenantId, metric);
    const limit = Number(
      this.mergeLimit(
        limitRaw,
        override ? Number(override.override_limit) : undefined,
      ),
    );
    const row = await this.usage.findOne({
      where: {
        subscription_id: subscription.id,
        period_month: currentPeriodMonth(),
      },
    });
    const used = row
      ? Number((row as unknown as Record<string, unknown>)[usageColumn])
      : 0;

    if (used + amount > limit) {
      throw new AppError(ErrorCode.USAGE_LIMIT_EXCEEDED, {
        message: `Usage limit reached for ${metric} (${used}/${limit})`,
        publicContext: { metric, used, limit, requested: amount },
      });
    }
  }

  /**
   * Throws (422) when creating `amount` more of a COUNT-limited resource would
   * exceed the plan's absolute cap (e.g. max_branches, max_users). The caller
   * passes the CURRENT count from the resource's own repository; a null/absent
   * plan limit means unlimited. No-op under free mode / active override, matching
   * `assertWithinLimit` — so count limits behave identically to usage quotas.
   *
   * Phase 1.4 (closes G2): now also reads the override table and the
   * capacity ledger, same as {@link assertResourceWithinLimit}. Before this,
   * a paid "+1 branch" add-on would display correctly in the usage view but
   * still 422 here, because this method only ever read the bare plan column.
   */
  async assertCountWithinLimit(
    tenantId: string,
    limitColumn: CountLimitColumn,
    currentCount: number,
    amount = 1,
  ): Promise<void> {
<<<<<<< HEAD
    // Scoped by the capability this cap belongs to, exactly like the metered
    // paths. Asking the UNSCOPED question here is what made branch creation
    // and staff invites fail with a bare 404 for a tenant running on a
    // super-admin grant: enforcement was reported as on, and the next line
    // then demanded a subscription that by design does not exist.
    if (
      !(await this.access.isEnforced(tenantId, undefined, [
        COUNT_LIMIT_FEATURE[limitColumn],
      ]))
    ) {
      return;
    }

    const subscription = await this.findCurrentSubscriptionWithPlan(tenantId);
    if (!subscription) return; // enforced but no plan to compare against
=======
    const cap = await this.countCapLimit(tenantId, { column: limitColumn });
    if (cap) this.assertUnderCap(cap, currentCount, amount);
  }

  /**
   * Throws (422) when creating `amount` more of a count-limited RESOURCE would
   * exceed the plan's absolute cap — the generic form of
   * {@link assertCountWithinLimit}, keyed by the metric rather than the plan
   * column, so a call site names the thing it is creating ("customers") rather
   * than a database column ("max_customers").
   *
   * Scoped by the capability the resource belongs to
   * ({@link RESOURCE_LIMIT_FEATURE}), so the whole access model applies without
   * restating it: a paid tenant is capped by its plan, a tenant on a
   * super-admin feature grant is `UNMETERED_BY_PLAN` and passes, a tenant in
   * FREE mode passes, and a DENIED tenant is refused by the centralized policy
   * rather than by a subscription lookup.
   *
   * Refuses to enforce a metric that is not in {@link ENFORCED_RESOURCE_LIMITS}
   * — a deliberate, reviewed list. A plan column existing is not a reason to
   * start rejecting writes, and the failure mode of getting that wrong (e.g.
   * refusing to record a payment that already cleared) is worse than the
   * missing cap. This throws rather than silently passing so the mistake
   * surfaces in tests, not in production.
   */
  async assertResourceWithinLimit(
    tenantId: string,
    metric: ResourceMetric,
    currentCount: number,
    amount = 1,
    manager?: EntityManager,
  ): Promise<void> {
    const cap = await this.countCapLimit(tenantId, { resource: metric }, manager);
    if (cap) this.assertUnderCap(cap, currentCount, amount);
  }

  /**
   * BAO-06 — a count cap checked and the row it guards written ATOMICALLY.
   *
   * `assertResourceWithinLimit` / `assertCountWithinLimit` take a count the caller
   * read BEFORE inserting, so N concurrent creates all saw "room for one more"
   * and all inserted. This closes that gap the way `assertUserSeatWithinLimit`
   * does: when a cap applies, the TENANT row is locked for the rest of the
   * transaction (a natural per-tenant mutex), the count is taken UNDER the lock
   * (`count(manager)`), and `write(manager)` inserts in the same transaction —
   * the next caller blocks on the lock until this commit, then re-counts and
   * sees the true total.
   *
   * `FOR NO KEY UPDATE`, not `FOR UPDATE`: it still excludes every other cap
   * check, but it does not block the foreign-key checks (`FOR KEY SHARE`) of
   * unrelated inserts under the tenant (appointments, messages…), which a plain
   * `FOR UPDATE` would stall for the whole transaction. Only a tenant whose
   * plan really caps these resources takes the lock — free mode, trials, grants
   * and unlimited plans run `write` straight through.
   *
   * `amount` is added to the count for every cap (several caps share one count,
   * e.g. a file's bytes against both `storageBytes` and `uploadedFiles`).
   * Never call this with a `write` that waits on the network: the lock is held
   * until it returns.
   */
  async withCountCap<T>(
    tenantId: string,
    caps: readonly CountCap[],
    count: (manager: EntityManager) => Promise<number>,
    write: (manager: EntityManager) => Promise<T>,
    amount = 1,
  ): Promise<T> {
    return this.subscriptions.manager.transaction(async (manager) => {
      const applicable: ResolvedCountCap[] = [];
      for (const cap of caps) {
        const resolved = await this.countCapLimit(tenantId, cap, manager);
        if (resolved) applicable.push(resolved);
      }
      if (applicable.length > 0) {
        await manager.query(
          'SELECT id FROM tenants WHERE id = $1 FOR NO KEY UPDATE',
          [tenantId],
        );
        const current = await count(manager);
        for (const cap of applicable) this.assertUnderCap(cap, current, amount);
      }
      return write(manager);
    });
  }

  /**
   * The effective limit of one count cap, or null when none applies (free mode,
   * trial, grants, no cap on the plan). ONE implementation for every count cap:
   * scoped by the capability the cap belongs to, so the whole access model
   * applies without restating it — a paid tenant is capped by its plan, a tenant
   * on a super-admin grant is `UNMETERED_BY_PLAN` and passes, a DENIED tenant is
   * refused by the centralized policy. Effective limit = max(plan, admin
   * override) + purchased capacity.
   *
   * A resource cap refuses a metric that is not in {@link ENFORCED_RESOURCE_LIMITS}
   * — a deliberate, reviewed list. A plan column existing is not a reason to
   * start rejecting writes, and the failure mode of getting that wrong (e.g.
   * refusing to record a payment that already cleared) is worse than the missing
   * cap. This throws rather than silently passing so the mistake surfaces in
   * tests, not in production.
   */
  private async countCapLimit(
    tenantId: string,
    cap: CountCap,
    manager?: EntityManager,
  ): Promise<ResolvedCountCap | null> {
    let metric: ResourceMetric;
    let limitColumn: string;
    let featureKey: string;
    let detail: string;
    if ('resource' in cap) {
      metric = cap.resource;
      if (!ENFORCED_RESOURCE_LIMITS.has(metric)) {
        throw new Error(
          `Resource limit "${metric}" is reporting-only and must not be enforced — see ` +
            'ENFORCED_RESOURCE_LIMITS in feature-registry.ts for the reviewed rationale. ' +
            'Add it there (with a reason) before enforcing it at a call site.',
        );
      }
      limitColumn = RESOURCE_LIMIT_MAP[metric];
      featureKey = RESOURCE_LIMIT_FEATURE[metric];
      detail = `resource:${metric}`;
    } else {
      metric = COLUMN_TO_RESOURCE_METRIC[cap.column];
      limitColumn = cap.column;
      featureKey = COUNT_LIMIT_FEATURE[cap.column];
      detail = `count:${cap.column}`;
    }

    const subscription = await this.enforcedPlan(
      tenantId,
      [featureKey],
      detail,
      manager,
    );
    if (!subscription) return null; // no plan quota applies
>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4
    const limitRaw = (subscription.plan as unknown as Record<string, unknown>)[
      limitColumn
    ];
    if (limitRaw === null || limitRaw === undefined) return null; // unlimited

<<<<<<< HEAD
    const metric = COLUMN_TO_RESOURCE_METRIC[limitColumn];
    const [override, capacityMap] = await Promise.all([
      this.limitOverrides.getActive(tenantId, metric),
      this.ledger.capacityMap(tenantId),
=======
    const [override, capacityMap] = await Promise.all([
      this.limitOverrides.getActive(tenantId, metric, manager),
      this.ledger.capacityMap(tenantId, manager),
>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4
    ]);
    const limit = Number(
      this.mergeLimit(
        limitRaw,
        override ? Number(override.override_limit) : undefined,
        capacityMap.get(metric) ?? 0,
      ),
    );
<<<<<<< HEAD
    if (currentCount + amount > limit) {
      throw new AppError(ErrorCode.UNPROCESSABLE_ENTITY, {
        message: `Plan limit reached for ${limitColumn} (${currentCount}/${limit})`,
        publicContext: {
          limit: limitColumn,
          current: currentCount,
          max: limit,
=======
    return { limit, limitColumn };
  }

  private assertUnderCap(
    cap: ResolvedCountCap,
    currentCount: number,
    amount: number,
  ): void {
    if (currentCount + amount > cap.limit) {
      throw new AppError(ErrorCode.USAGE_LIMIT_EXCEEDED, {
        message: `Plan limit reached for ${cap.limitColumn} (${currentCount}/${cap.limit})`,
        publicContext: {
          limit: cap.limitColumn,
          current: currentCount,
          max: cap.limit,
>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4
          requested: amount,
        },
      });
    }
  }

  /**
<<<<<<< HEAD
   * Throws (422) when creating `amount` more of a count-limited RESOURCE would
   * exceed the plan's absolute cap — the generic form of
   * {@link assertCountWithinLimit}, keyed by the metric rather than the plan
   * column, so a call site names the thing it is creating ("customers") rather
   * than a database column ("max_customers").
   *
   * Scoped by the capability the resource belongs to
   * ({@link RESOURCE_LIMIT_FEATURE}), so the whole access model applies without
   * restating it: a paid tenant is capped by its plan, a tenant on a
   * super-admin feature grant is `UNMETERED_BY_PLAN` and passes, a tenant in
   * FREE mode passes, and a DENIED tenant is refused by the centralized policy
   * rather than by a subscription lookup.
   *
   * Refuses to enforce a metric that is not in {@link ENFORCED_RESOURCE_LIMITS}
   * — a deliberate, reviewed list. A plan column existing is not a reason to
   * start rejecting writes, and the failure mode of getting that wrong (e.g.
   * refusing to record a payment that already cleared) is worse than the
   * missing cap. This throws rather than silently passing so the mistake
   * surfaces in tests, not in production.
   */
  async assertResourceWithinLimit(
    tenantId: string,
    metric: ResourceMetric,
    currentCount: number,
    amount = 1,
    manager?: EntityManager,
  ): Promise<void> {
    if (!ENFORCED_RESOURCE_LIMITS.has(metric)) {
      throw new Error(
        `Resource limit "${metric}" is reporting-only and must not be enforced — see ` +
          'ENFORCED_RESOURCE_LIMITS in feature-registry.ts for the reviewed rationale. ' +
          'Add it there (with a reason) before enforcing it at a call site.',
      );
    }

    if (
      !(await this.access.isEnforced(tenantId, manager, [
        RESOURCE_LIMIT_FEATURE[metric],
      ]))
    ) {
      return;
    }

    const subscription = await this.findCurrentSubscriptionWithPlan(
      tenantId,
      manager,
    );
    if (!subscription) return; // enforced but no plan to compare against
    const limitColumn = RESOURCE_LIMIT_MAP[metric];
    const limitRaw = (subscription.plan as unknown as Record<string, unknown>)[
      limitColumn
    ];
    if (limitRaw === null || limitRaw === undefined) return; // unlimited

    // Phase 1.4 (closes G2): override + purchased capacity, same formula
    // {@link assertCountWithinLimit} now uses.
    const [override, capacityMap] = await Promise.all([
      this.limitOverrides.getActive(tenantId, metric, manager),
      this.ledger.capacityMap(tenantId, manager),
    ]);
    const limit = Number(
      this.mergeLimit(
        limitRaw,
        override ? Number(override.override_limit) : undefined,
        capacityMap.get(metric) ?? 0,
      ),
    );
    if (currentCount + amount > limit) {
      throw new AppError(ErrorCode.UNPROCESSABLE_ENTITY, {
        message: `Plan limit reached for ${limitColumn} (${currentCount}/${limit})`,
        publicContext: {
          limit: limitColumn,
          current: currentCount,
          max: limit,
          requested: amount,
        },
      });
    }
  }

  /**
=======
>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4
   * FND-007 — atomic seat-cap (`max_users`) check-and-admit. Unlike the
   * metered metrics above, there is no accumulator column for a live
   * COUNT-based cap — `assertCountWithinLimit` reads a caller-supplied count
   * that was fetched BEFORE this call, which is exactly the check-then-act
   * gap: two concurrent callers can both count N, both see room for one
   * more, and both insert. Fixed here by locking the TENANT row (a natural
   * per-tenant mutex) for the remainder of `manager`'s transaction — a
   * second concurrent call blocks on that lock until the first commits (or
   * rolls back), then re-counts and sees the TRUE post-insert total. Must be
   * called INSIDE the same transaction as the user INSERT it is guarding,
   * with the insert placed AFTER this returns.
   *
   * Seat additions are a rare, low-frequency admin action (not a hot metered
   * path), so the row lock's serialization cost — the concern AD-10 raised
   * against `SELECT … FOR UPDATE` for the high-frequency quota metrics — does
   * not apply here.
   */
  async assertUserSeatWithinLimit(
    tenantId: string,
    manager: EntityManager,
    amount = 1,
  ): Promise<void> {
<<<<<<< HEAD
    if (
      !(await this.access.isEnforced(tenantId, manager, [
        COUNT_LIMIT_FEATURE.max_users,
      ]))
    ) {
      return;
    }
=======
    const planned = await this.access.meteringPlan(
      tenantId,
      manager,
      [COUNT_LIMIT_FEATURE.max_users],
      { surface: 'service', detail: 'UsageService.meter:seat' },
    );
    // No plan means no seat cap to enforce (free mode, trial, grants). A denied
    // tenant threw above.
    if (!planned) return;
>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4

    await manager.query('SELECT id FROM tenants WHERE id = $1 FOR UPDATE', [
      tenantId,
    ]);

<<<<<<< HEAD
    const subscription = await manager.getRepository(Subscription).findOne({
      where: {
        tenant: { id: tenantId },
        status: Not(SubscriptionStatus.CANCELLED),
        deleted_at: IsNull(),
      },
      relations: { plan: true },
      order: { created_at: 'DESC' },
    });
    // No plan means no seat cap to enforce. This used to throw a bare 404
    // ("No active subscription found for this tenant"), which surfaced to an
    // operator inviting staff as a confusing not-found rather than anything to
    // do with billing — and blocked tenants the platform had deliberately
    // granted access to.
    if (!subscription) return;
=======
    // The row the access decision was made from — not "the newest
    // non-cancelled one", which is a different selection.
    const subscription = await this.loadPlanSubscription(
      planned.subscriptionId,
      manager,
    );
    if (!subscription) throw this.planVanished();
>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4
    const limitRaw = (subscription.plan as unknown as Record<string, unknown>)
      .max_users;
    if (limitRaw === null || limitRaw === undefined) return; // unlimited

    // Phase 1.4 (closes G2): override + purchased capacity, same formula
    // the other two count-based asserts use. Reads inside the already-open
    // `manager` transaction — no new lock, just two more SELECTs guarded by
    // the tenant-row lock already taken above.
    const [override, capacityMap] = await Promise.all([
      this.limitOverrides.getActive(tenantId, 'employees', manager),
      this.ledger.capacityMap(tenantId, manager),
    ]);
    const limit = Number(
      this.mergeLimit(
        limitRaw,
        override ? Number(override.override_limit) : undefined,
        capacityMap.get('employees') ?? 0,
      ),
    );
    const currentUsers = await manager
      .getRepository(User)
      .count({ where: { tenant: { id: tenantId } as Tenant } });
    if (currentUsers + amount > limit) {
<<<<<<< HEAD
      throw new AppError(ErrorCode.UNPROCESSABLE_ENTITY, {
=======
      throw new AppError(ErrorCode.USAGE_LIMIT_EXCEEDED, {
>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4
        message: `Plan limit reached for max_users (${currentUsers}/${limit})`,
        publicContext: {
          limit: 'max_users',
          current: currentUsers,
          max: limit,
          requested: amount,
        },
      });
    }
  }

  /**
   * Average per-period usage for a metered metric over the last N periods
   * (null when the tenant has no subscription or no usage history yet). Pure
   * aggregate number — feeds the billing-upgrade AI cost estimate's
   * "historical aggregate consumption" input without exposing any raw
   * tenant/customer content.
   */
  async getHistoricalAverage(
    tenantId: string,
    metric: UsageMetric,
    periods = 3,
  ): Promise<number | null> {
    const subscription = await this.findCurrentSubscription(tenantId);
    if (!subscription) return null;
    const { usageColumn } = USAGE_METRIC_MAP[metric];
    const rows = await this.usage.find({
      where: { subscription_id: subscription.id },
      order: { period_month: 'DESC' },
      take: periods,
    });
    if (rows.length === 0) return null;
    const total = rows.reduce(
      (sum, r) =>
        sum + Number((r as unknown as Record<string, unknown>)[usageColumn]),
      0,
    );
    return total / rows.length;
  }

  /** Raw usage row for a period (zeros if none yet). */
  async getUsage(tenantId: string, periodMonth?: string) {
    // Non-throwing: a tenant on a super-admin grant has no subscription but
    // does have recorded usage, and reporting its own consumption back to it
    // must not 404.
    const subscription = await this.findCurrentSubscription(tenantId);
    const period = periodMonth ?? currentPeriodMonth();

    const row = await this.usage.findOne({
      where: this.rowFilter(tenantId, subscription?.id ?? null, period),
    });

    return {
      tenantId,
      subscriptionId: subscription?.id ?? null,
      periodMonth: period,
      aiTokensUsed: row ? Number(row.ai_tokens_used) : 0,
      whatsappMessagesUsed: row?.whatsapp_messages_used ?? 0,
      appointmentsUsed: row?.appointments_used ?? 0,
      campaignsUsed: row?.campaigns_used ?? 0,
      updatedAt: row?.updated_at ?? null,
    };
  }

  /** Usage vs plan limits, with remaining + percentage per metric. */
  async getBreakdown(tenantId: string, periodMonth?: string) {
    // Non-throwing. This used to `resolveSubscription(…)` and 404 for any
    // tenant without one, which made `GET /usage/breakdown`, the AI
    // GET_USAGE_QUOTA tool and the billing-upgrade estimate all fail for
    // clinics running on a super-admin grant — tenants whose usage the
    // platform now records precisely so it can be reported.
    const subscription = await this.findCurrentSubscriptionWithPlan(tenantId);
    const usage = await this.getUsage(tenantId, periodMonth);
    const plan = (subscription?.plan ?? {}) as unknown as Record<
      string,
      unknown
    >;
    const overrides = await this.limitOverrides.getActiveMap(tenantId);
    // Phase 1.4: a metered metric's TRUE remaining capacity includes any
    // prepaid credit balance — without this, a tenant who bought AI-token
    // credits would see `remaining: 0` here once the plan allowance is
    // exhausted, even though `incrementIfWithinLimit` would still admit
    // their next turn. This is exactly the "reporting and enforcement agree"
    // requirement the plan's testing strategy calls for.
    const creditBalances = await this.credits.balanceMap(tenantId);

    // Public shape is additive-only from here — the historical 5 fields,
    // derived from the same single line formula used everywhere (buildLine),
    // plus `creditBalance` (Pricing Catalog plan §19's AI-credits card needs
    // the RAW purchased-credit portion split out from the merged `limit`,
    // e.g. to render "plan allowance remaining" vs "credit balance" as two
    // separate numbers — `limit` already equals
    // `max(plan, override) + creditBalance` when finite, per `mergeLimit`).
    const line = (used: number, limitRaw: unknown, metric: string) => {
      const creditBalance = creditBalances.get(metric)?.balanceUnits ?? 0;
      const l = this.buildLine(
        used,
        this.mergeLimit(limitRaw, overrides.get(metric), creditBalance),
      );
      return {
        used: l.used,
        limit: l.limit,
        remaining: l.remaining,
        percentUsed: l.percentUsed,
        exceeded: l.exceeded,
        creditBalance,
      };
    };

    return {
      tenantId,
      periodMonth: usage.periodMonth,
      planId: subscription?.plan?.id ?? null,
      planName: subscription?.plan?.name ?? null,
      metrics: {
        aiTokens: line(usage.aiTokensUsed, plan.max_ai_tokens, 'AI_TOKENS'),
        whatsappMessages: line(
          usage.whatsappMessagesUsed,
          plan.max_whatsapp_messages,
          'WHATSAPP_MESSAGES',
        ),
        appointments: line(
          usage.appointmentsUsed,
          plan.max_appointments,
          'APPOINTMENTS',
        ),
        campaigns: line(usage.campaignsUsed, plan.max_campaigns, 'CAMPAIGNS'),
      },
    };
  }

  /**
   * The SINGLE authoritative breakdown for EVERY metric (metered + count-based).
   *
   * Resolves the tenant's subscription + plan ONCE, reads the metered usage row
   * ONCE, and checks enforcement ONCE, then produces a uniform
   * {used,limit,remaining,percentUsed,exceeded,unlimited,blocked} line per metric.
   * Metered metrics read `subscription_usage`; count-based metrics use the LIVE
   * `counts` supplied by the caller (whose own repositories own those tables)
   * combined with the plan limit resolved via `RESOURCE_LIMIT_MAP`. Every limit
   * therefore still comes from `SubscriptionPlan` — this method never hardcodes
   * one. Non-throwing: a tenant with no subscription yields all-unlimited lines
   * with `used` from the live counts.
   */
  async getUnifiedBreakdown(
    tenantId: string,
    counts: Partial<Record<ResourceMetric, number>> = {},
    periodMonth?: string,
  ): Promise<Record<string, UnifiedUsageLine>> {
    const enforced = await this.access.isEnforced(tenantId).catch(() => true);
    const subscription = await this.findCurrentSubscriptionWithPlan(tenantId);
    const plan = subscription?.plan as unknown as
      | Record<string, unknown>
      | undefined;
    const period = periodMonth ?? currentPeriodMonth();
    // Reads the subscription-less row too, so an override tenant's consumption
    // shows up here rather than reporting a flat zero.
    const usageRow = await this.usage.findOne({
      where: this.rowFilter(tenantId, subscription?.id ?? null, period),
    });
    const overrides = await this.limitOverrides.getActiveMap(tenantId);
    // Phase 1.4: the two additive sources — prepaid credit balance for the
    // 4 metered metrics, purchased capacity for the 15 count-based ones.
    // Fetched once each, same "resolve everything once" discipline this
    // method's own docblock already commits to.
    const [creditBalances, capacityMap] = await Promise.all([
      this.credits.balanceMap(tenantId),
      this.ledger.capacityMap(tenantId),
    ]);
    const uv = (col: string): number =>
      usageRow
        ? Number((usageRow as unknown as Record<string, unknown>)[col])
        : 0;

    const out: Record<string, UnifiedUsageLine> = {
      aiTokens: this.buildLine(
        uv('ai_tokens_used'),
        this.mergeLimit(
          plan?.max_ai_tokens,
          overrides.get('AI_TOKENS'),
          creditBalances.get('AI_TOKENS')?.balanceUnits ?? 0,
        ),
        enforced,
      ),
      whatsappMessages: this.buildLine(
        uv('whatsapp_messages_used'),
        this.mergeLimit(
          plan?.max_whatsapp_messages,
          overrides.get('WHATSAPP_MESSAGES'),
          creditBalances.get('WHATSAPP_MESSAGES')?.balanceUnits ?? 0,
        ),
        enforced,
      ),
      appointments: this.buildLine(
        uv('appointments_used'),
        this.mergeLimit(
          plan?.max_appointments,
          overrides.get('APPOINTMENTS'),
          creditBalances.get('APPOINTMENTS')?.balanceUnits ?? 0,
        ),
        enforced,
      ),
      campaigns: this.buildLine(
        uv('campaigns_used'),
        this.mergeLimit(
          plan?.max_campaigns,
          overrides.get('CAMPAIGNS'),
          creditBalances.get('CAMPAIGNS')?.balanceUnits ?? 0,
        ),
        enforced,
      ),
    };
    for (const [metric, col] of Object.entries(RESOURCE_LIMIT_MAP)) {
      out[metric] = this.buildLine(
        counts[metric as ResourceMetric] ?? 0,
        this.mergeLimit(
          plan?.[col],
          overrides.get(metric),
          capacityMap.get(metric) ?? 0,
        ),
        enforced,
      );
    }
    return out;
  }

  /**
   * The unified storage-limit formula (plan §11) — `min(commercial,
   * platformCeil)`, computed ONCE so the enforcement seam
   * (`FileUploadService.register`) and the reporting path
   * (`getUnifiedBreakdown`'s `storageBytes` line, via `RESOURCE_LIMIT_MAP`)
   * can never diverge:
   *
   *   commercial   = planBytes === null ? +∞ : planBytes + addonBytes
   *   platformCeil = uploads.tenant_quota_gb × 1024³   (hard safety cap)
   *   result       = min(commercial, platformCeil)
   *
   * Storage remains `eligibility: 'blocked'` in the sellable-resource
   * registry (Phase 1.1) — `file_uploads.file_size` is client-claimed and
   * the real object store is unmetered, so nothing sells `storageBytes`
   * yet and `addonBytes` is always 0 in practice today. This method exists
   * now so the day it unblocks, both call sites read the same number
   * without either one needing to change.
   *
   * NOT YET WIRED into `FileUploadService.register()` — that file's two
   * existing sequential checks (the platform-ceiling comparison at
   * `file-upload.service.ts:64-70` and the plan-cap call to
   * `assertResourceWithinLimit('storageBytes', ...)` at `:78-83`, which
   * itself already closed G2 above) already enforce the correct numbers
   * today; replacing them with this single formula is a refactor of a
   * security-relevant upload path with no user-facing behaviour change
   * while storage stays unsellable, deliberately left for the change that
   * actually unblocks storage rather than bundled in here.
   */
  async effectiveStorageLimit(
    tenantId: string,
    manager?: EntityManager,
  ): Promise<number> {
    const [subscription, capacityMap, tenantQuotaGb] = await Promise.all([
      this.findCurrentSubscriptionWithPlan(tenantId, manager),
      this.ledger.capacityMap(tenantId, manager),
      this.platformSettings.getTyped<number>(SettingKey.TENANT_QUOTA_GB),
    ]);
    const planBytesRaw = (
      subscription?.plan as unknown as Record<string, unknown> | undefined
    )?.max_storage_bytes;
    const addonBytes = capacityMap.get('storageBytes') ?? 0;
    const commercial =
      planBytesRaw === null || planBytesRaw === undefined
        ? Infinity
        : Number(planBytesRaw) + addonBytes;
    const platformCeil = tenantQuotaGb * 1024 * 1024 * 1024;
    return Math.min(commercial, platformCeil);
  }

  /**
   * The one effective-limit formula (Phase 1.4, plan §18): raises `planRaw`
   * to an active tenant override's limit (never below it), then adds
   * `additiveDelta` on top — purchased CAPACITY for count-based metrics
   * (from {@link TenantEntitlementLedgerService.capacityMap}) or available
   * CREDIT balance for metered metrics (from
   * {@link TenantMetricCreditsService.balanceMap}), depending on the
   * caller. Never disturbs an unlimited (null) plan limit — unlimited stays
   * unlimited regardless of override/delta. A no-op (`planRaw` unchanged
   * except for the `Number()` coercion `buildLine` already applied
   * downstream) when neither an override nor a delta applies — with no
   * override rows and no ledger/credit rows, this is byte-identical to the
   * pre-Phase-1 `max(plan, override)` formula, which is what backward
   * compatibility on deploy requires.
   */
  private mergeLimit(
    planRaw: unknown,
    overrideLimit: number | undefined,
    additiveDelta = 0,
  ): unknown {
    if (planRaw === null || planRaw === undefined) return planRaw;
    return Math.max(Number(planRaw), overrideLimit ?? 0) + additiveDelta;
  }

  /** The one line formula — used by getBreakdown and getUnifiedBreakdown. */
  private buildLine(
    used: number,
    limitRaw: unknown,
    enforced = false,
  ): UnifiedUsageLine {
    const limit =
      limitRaw === null || limitRaw === undefined ? null : Number(limitRaw);
    const exceeded = limit === null ? false : used > limit;
    return {
      used,
      limit,
      remaining: limit === null ? null : Math.max(limit - used, 0),
      percentUsed:
        limit === null || limit === 0
          ? null
          : +((used / limit) * 100).toFixed(1),
      exceeded,
      unlimited: limit === null,
      blocked: exceeded && enforced,
    };
  }

<<<<<<< HEAD
  /** Non-throwing current subscription WITH plan (for the unified breakdown). */
=======
  /**
   * Non-throwing current subscription WITH plan (for the unified breakdown).
   *
   * T045 (015-db-api-efficiency-audit, P7-2/ORM-001): `findOne` unconditionally
   * sets `take: 1` internally (research.md R-01), so the `relations: { plan:
   * true }` join here cost 2 round trips on EVERY call — and this is a shared
   * private helper called from 6 sites in this file, so the fix compounds.
   * Rewritten as a query builder: `plan` stays a real `leftJoinAndSelect`
   * (its columns are read dynamically by every caller), the tenant filter
   * moves to the FK column resolved from entity metadata (no entity exposes
   * it as a plain property — R-11), and `.limit(1)` replaces the implicit
   * `take: 1` — `SelectQueryBuilder` only enters the two-query branch on
   * `skip`/`take`, never on `limit`/`offset` (R-10). The hand-written
   * `deleted_at IS NULL` is dropped: `Subscription` has `@DeleteDateColumn`,
   * so the query builder injects the identical predicate for the main alias
   * automatically — one fewer copy that could drift.
   */
>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4
  private findCurrentSubscriptionWithPlan(
    tenantId: string,
    manager?: EntityManager,
  ): Promise<Subscription | null> {
    const repo = manager
      ? manager.getRepository(Subscription)
      : this.subscriptions;
<<<<<<< HEAD
    return repo.findOne({
      where: {
        tenant: { id: tenantId },
        status: Not(SubscriptionStatus.CANCELLED),
        deleted_at: IsNull(),
      },
      relations: { plan: true },
      order: { created_at: 'DESC' },
    });
=======
    const tenantFk = this.fk(repo, 'tenant');
    return repo
      .createQueryBuilder('s')
      .leftJoinAndSelect('s.plan', 'plan')
      .where(`s."${tenantFk}" = :tenantId`, { tenantId })
      .andWhere('s.status != :cancelled', {
        cancelled: SubscriptionStatus.CANCELLED,
      })
      .orderBy('s.created_at', 'DESC')
      .limit(1)
      .getOne();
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
>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4
  }

  // ──────────────────────────── Private helpers ──────────────────────────── //

  /**
<<<<<<< HEAD
   * The plan to enforce against — or a POLICY DENIAL when there is none.
   *
   * This replaces a `resolveSubscription()` that threw
   * `404 No active subscription found for this tenant`, and it is the last
   * place that message could still reach a client. The problem was not the
   * absence of a subscription; it was WHO decided. `isEnforced` reports `true`
   * for a DENIED tenant on purpose (fail closed on worker and bot paths that
   * never meet a guard), so "enforced but no plan" arrived here meaning
   * "refused", and the usage layer answered it with a bare not-found about the
   * platform's own billing internals — on public booking and guest chat, to
   * unauthenticated visitors.
   *
   * Now the question goes back to the authority. `assertAccess` raises the
   * platform's standard access-denied error, whose public payload carries only
   * the access source and the capability; the subscription state stays in
   * `internalContext`. A `null` return means access IS allowed and there is
   * simply no plan — possible in shadow mode, or when a grant lands between
   * `isEnforced` and this read — and the caller records usage without a cap
   * rather than inventing one.
=======
   * The plan quotas apply against for this call, or `null` when none do,
   * decided by the access authority and never re-derived here.
   *
   * `AccessControlService.meteringPlan` throws for a DENIED tenant (the
   * platform's standard access-denied error: its public payload carries only
   * the access source and the capability, the subscription state stays in
   * `internalContext`), returns `null` for every grant with no plan behind it,
   * and otherwise names the subscription the decision was made FROM. That exact
   * row is loaded here. This used to be "the newest non-cancelled
   * subscription", a different selection from the authority's, so a tenant the
   * authority had just refused (newest row PENDING_PAYMENT, or an older ACTIVE
   * row masked by a newer CANCELLED one) was still metered and admitted on
   * every path with no route guard (public booking, waitlist accept, AI).
>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4
   *
   * FND-047: `manager` is threaded through both reads so a call from inside an
   * open `dataSource.transaction()` reuses that transaction's own connection
   * instead of borrowing a second one from the pool.
   */
<<<<<<< HEAD
  private async requirePlanOrDeny(
    tenantId: string,
    metric: UsageMetric,
    manager?: EntityManager,
  ): Promise<Subscription | null> {
    const subscription = await this.findCurrentSubscriptionWithPlan(
      tenantId,
      manager,
    );
    if (subscription) return subscription;

    await this.access.assertAccess(
      tenantId,
      featuresForMetric(metric)[0] ?? null,
      {
        surface: 'service',
        detail: `UsageService.meter:${metric}`,
      },
    );
    return null;
  }

=======
  private async enforcedPlan(
    tenantId: string,
    featureKeys: readonly string[],
    detail: string,
    manager?: EntityManager,
  ): Promise<Subscription | null> {
    const planned = await this.access.meteringPlan(
      tenantId,
      manager,
      featureKeys,
      { surface: 'service', detail: `UsageService.${detail}` },
    );
    if (!planned) return null;
    const subscription = await this.loadPlanSubscription(
      planned.subscriptionId,
      manager,
    );
    if (!subscription) throw this.planVanished();
    return subscription;
  }

  /** The decided-on subscription WITH its plan, by id (one round trip). */
  private loadPlanSubscription(
    subscriptionId: string,
    manager?: EntityManager,
  ): Promise<Subscription | null> {
    const repo = manager
      ? manager.getRepository(Subscription)
      : this.subscriptions;
    return repo
      .createQueryBuilder('s')
      .leftJoinAndSelect('s.plan', 'plan')
      .where('s.id = :subscriptionId', { subscriptionId })
      .limit(1)
      .getOne();
  }

  /**
   * The subscription an allowed decision was made from vanished between the
   * decision and this read. A quota cannot be enforced against a plan that is
   * gone, and guessing "unlimited" would be a bypass, so the unit is refused.
   */
  private planVanished(): AppError {
    return new AppError(ErrorCode.NO_ACTIVE_SUBSCRIPTION, {
      internalContext: { reason: 'decided-on subscription no longer exists' },
    });
  }

>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4
  /** Non-throwing variant for best-effort metering (returns null when none). Same FND-047 manager-threading rule as `resolveSubscription`. */
  private findCurrentSubscription(
    tenantId: string,
    manager?: EntityManager,
  ): Promise<Subscription | null> {
    const repo = manager
      ? manager.getRepository(Subscription)
      : this.subscriptions;
    return repo.findOne({
      where: {
        tenant: { id: tenantId },
        status: Not(SubscriptionStatus.CANCELLED),
        deleted_at: IsNull(),
      },
      order: { created_at: 'DESC' },
    });
  }
}
