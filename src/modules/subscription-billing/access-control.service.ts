import { Injectable, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectRepository } from '@nestjs/typeorm';
import { EntityManager, IsNull, Repository } from 'typeorm';

import { Subscription } from '../../entities/SaaS-Core/Subscription';
import { FeatureDefinition } from '../../entities/SaaS-Core/FeatureDefinition';
import { FeaturePlan } from '../../entities/SaaS-Core/FeaturePlan';
import { SubscriptionInvoice } from '../../entities/SaaS-Core/SubscriptionInvoice';
import { SubscriptionPlan } from '../../entities/SaaS-Core/SubscriptionPlan';
import {
  InvoiceStatus,
  SubscriptionStatus,
  TenantApprovalStatus,
} from '../../entities/enums';
import { AppError, ErrorCode } from '../../common/errors';

import { BillingModeService } from './billing-mode.service';
import { FreeAccessOverrideService } from './free-access-override.service';
import { FeatureFlagService, FlagState } from './feature-flag.service';
import {
  FEATURE_KEYS,
  FEATURE_REGISTRY,
  FeatureKey,
  grantCovers,
  isFeatureKey,
  isPlanOwnedFeature,
  planGrantedFeaturesOf,
} from '../entitlements/feature-registry';
import {
  AccessSource,
  GrantProvenance,
  QuotaPolicy,
  TenantAccessDecision,
  deniedDecision,
  isBillingRestricted,
} from '../entitlements/tenant-access-decision';
import { AccessCacheService } from './access-cache.service';
import { accessDeniedError } from './access-denial';
import { TenantTrialService } from './tenant-trial.service';
import { effectiveSubscriptionStatus, resolveGraceDays } from './subscription-status';
import {
  AccessPolicyModeService,
  DenialSite,
} from './access-policy-mode.service';
import { findHeldPayment } from './held-payment';
import { PlanFitService } from './plan-fit.service';
import type { PlanFitResourceKey } from './plan-fit.resources';

/**
 * @deprecated Use {@link TenantAccessDecision}. Retained so existing consumers
 * of `resolveAccess` keep compiling while they migrate.
 */
export interface AccessDecision {
  allowed: boolean;
  source: AccessSource;
  subscriptionId?: string;
  reason?: string;
  expiresAt?: Date | null;
}

/** What a LOCKED clinic is over, against the plan it is trying to activate. */
export interface PlanReconciliation {
  planId: string;
  exceeded: PlanFitResourceKey[];
}

/** Everything one round of reads yields, shared by `resolve`/`resolveAll`. */
interface AccessContext {
  base: BaseAccess;
  flags: Map<string, FlagState>;
  /** `feature_definitions.default_enabled`, by key. */
  defaults: Map<string, boolean>;
  /** `feature_plans` plan ids by key; absent/empty = available on all plans. */
  plans: Map<string, string[]>;
}

/** The tenant-wide half of the decision, before any capability is considered. */
interface BaseAccess {
  allowed: boolean;
  source: AccessSource;
  quotaPolicy: QuotaPolicy;
  subscriptionId?: string;
  planId?: string;
  /** See {@link TenantAccessDecision.planFeatures}. */
  planFeatures?: readonly FeatureKey[];
  reason?: string;
  expiresAt?: Date | null;
  /** See {@link TenantAccessDecision.lapsed}. */
  lapsed?: boolean;
  /** See {@link TenantAccessDecision.tenantBlock}. */
  tenantBlock?: { approvalStatus: string | null; isActive: boolean };
}

/**
 * THE authority on "may this tenant use this capability right now, and do plan
 * quotas apply to it?".
 *
 * Everything else consumes {@link TenantAccessDecision} — no guard, service,
 * worker or controller may ask "does this tenant have a subscription?" on its
 * own. That rule is the whole point: the question used to be spread across
 * `SubscriptionAccessGuard`, `FeatureGuard`, `FeatureResolverService` and three
 * `UsageService` methods, and they did not agree. A tenant admitted through a
 * super-admin feature override passed the route guard and was then refused by
 * the usage layer, which had re-derived the answer without the feature in hand.
 *
 * PRECEDENCE (first match wins):
 *   0. CLINIC STANDING           — the clinic itself must be APPROVED and
 *      active. Never approved, rejected, suspended, deactivated or deleted
 *      means NO access path exists at all — not FREE mode, not a trial, not an
 *      admin grant, not a feature grant, not a paid plan. Only `alwaysOn`
 *      capabilities (billing, support, the workspace shell) stay reachable, so
 *      the clinic can still reach a plan and pay. Enforced here so the
 *      surfaces that never meet `ActiveTenantGuard` (public links, metering,
 *      sweeps) cannot be talked past it.
 *   1. ADMINISTRATIVE SUSPENSION — an explicit `feature_flags.is_suspended`
 *      block. Outranks everything, including FREE mode and a paid plan,
 *      because it is the incident kill-switch and must not be defeatable by
 *      the tenant's billing state.
 *   2. PLATFORM FREE MODE        — the whole platform is ungated.
 *   3. ADMIN FREE ACCESS         — a tenant-wide `free_access_overrides` grant.
 *   3b. CLINIC FREE TRIAL        — the clinic's own running trial window
 *      (`tenants.trial_ends_at`, see `TenantTrialService`), stamped
 *      automatically at first approval in either billing mode. Ranks ABOVE a
 *      subscription: while it runs the clinic has free access — no plan or
 *      "Start free trial" click needed, whatever it has bought or left unpaid
 *      meanwhile; at `trial_ends_at` it lapses and rule 4 decides.
 *   4. ACTIVE SUBSCRIPTION       — a usable plan that includes the capability.
 *      A plan-owned capability (`PLAN_OWNED_FEATURES`: Insurance/NPHIES) is
 *      included exactly when the plan's own column switches it on.
 *   5. FEATURE OVERRIDE          — a super-admin per-feature grant, covering
 *      the toggled key AND its registry-declared dependency closure, never
 *      anything else.
 *   6. DENIED.
 *
 * Fails closed everywhere: an unknown feature key, an unresolvable tenant, or
 * an error inside the chain produce a denial, never a grant.
 */
@Injectable()
export class AccessControlService {
  constructor(
    @InjectRepository(Subscription)
    private readonly subscriptions: Repository<Subscription>,
    @InjectRepository(FeatureDefinition)
    private readonly definitions: Repository<FeatureDefinition>,
    @InjectRepository(FeaturePlan)
    private readonly featurePlans: Repository<FeaturePlan>,
    private readonly billingMode: BillingModeService,
    private readonly overrides: FreeAccessOverrideService,
    private readonly featureFlags: FeatureFlagService,
    private readonly config: ConfigService,
    private readonly cache: AccessCacheService,
    private readonly policyMode: AccessPolicyModeService,
    private readonly trial: TenantTrialService,
    @Optional() private readonly planFit?: PlanFitService,
  ) {}

  // ──────────────────────────── The authority ──────────────────────────── //

  /**
   * Resolve the full decision, optionally scoped to one capability. Pass
   * `featureKey` whenever gating a specific capability; pass `null` for the
   * tenant-wide question ("does this clinic have platform access at all?"),
   * where a per-feature override must NOT stand in for a subscription.
   */
  async resolve(
    tenantId: string,
    featureKey: FeatureKey | null = null,
    manager?: EntityManager,
  ): Promise<TenantAccessDecision> {
    if (featureKey === null) {
      // Reuses an already-cached context when one is warm, but never populates
      // the cache from here — this path skips the catalog reads, so storing it
      // would poison a later per-feature resolution with a half-built context.
      const warm = manager
        ? undefined
        : this.cache.get<AccessContext>(tenantId);
      const base = warm?.base ?? (await this.resolveBase(tenantId, manager));
      return { ...base, tenantId, featureKey: null };
    }
    const ctx = await this.loadContext(tenantId, manager);
    return this.decide(tenantId, featureKey, ctx);
  }

  /**
   * Whether a denial must actually BLOCK, or is only being observed.
   *
   * Every enforcement point — the two HTTP guards, the worker gate, the AI and
   * WhatsApp execution seams, the realtime gateway — asks this instead of
   * branching on the rollout mode itself. One switch, one implementation: see
   * {@link AccessPolicyModeService}. In `enforce` (the default) this is always
   * `true` and costs a boolean read.
   */
  shouldBlock(decision: TenantAccessDecision, site: DenialSite): boolean {
    return this.policyMode.shouldBlock(decision, site);
  }

  /**
   * Drops the tenant's cached access state here and on every other replica.
   *
   * Exposed on the authority (rather than making every caller reach for
   * `AccessCacheService`) so "what invalidates access?" has one answer that
   * lives next to "what decides access?".
   */
  invalidate(tenantId: string): void {
    this.cache.invalidate(tenantId);
  }

  /**
   * Every capability's decision for one tenant, from ONE set of reads.
   *
   * `FeatureResolverService` needs the whole picture to render the tenant's
   * effective-features view, and the super-admin console asks for it per
   * clinic. Resolving key-by-key would multiply the same four queries by the
   * size of the catalog — and, worse, invite a second implementation of the
   * per-feature rules, which is exactly the duplication this class exists to
   * remove.
   */
  async resolveAll(
    tenantId: string,
    manager?: EntityManager,
  ): Promise<Map<FeatureKey, TenantAccessDecision>> {
    const ctx = await this.loadContext(tenantId, manager);
    const out = new Map<FeatureKey, TenantAccessDecision>();
    for (const key of FEATURE_KEYS) {
      out.set(key, this.decide(tenantId, key, ctx));
    }
    return out;
  }

  /** The per-capability rules. Pure: every read already happened in `ctx`. */
  private decide(
    tenantId: string,
    featureKey: FeatureKey,
    ctx: AccessContext,
  ): TenantAccessDecision {
    const { base, flags } = ctx;

    const spec = FEATURE_REGISTRY[featureKey];
    if (!spec) {
      // Unreachable via the typed `@RequireFeature`, but reachable from a stale
      // DB row or an internal caller — deny rather than guess.
      return deniedDecision(tenantId, featureKey, 'Unknown feature key');
    }

    // 1. Administrative suspension outranks every grant path below.
    if (!spec.alwaysOn && flags.get(featureKey)?.suspended) {
      return deniedDecision(
        tenantId,
        featureKey,
        'Feature is administratively suspended for this tenant',
      );
    }

    // An always-on capability (billing, support, the workspace shell) is never
    // gated — a denied tenant still has to reach a plan and pay for one, or a
    // denial becomes a dead end with no route back.
    if (spec.alwaysOn) {
      return {
        allowed: true,
        tenantId,
        featureKey,
        source: base.source,
        subscriptionId: base.subscriptionId,
        planId: base.planId,
        // No plan means nothing to meter — never BLOCKED, which would
        // contradict `allowed: true`.
        quotaPolicy: base.allowed
          ? base.quotaPolicy
          : QuotaPolicy.UNMETERED_BY_PLAN,
        expiresAt: base.expiresAt,
      };
    }

    // 0. A clinic that is not in good standing has no access path: every grant
    // below — including a super-admin feature grant — is skipped.
    if (base.tenantBlock) {
      return {
        ...deniedDecision(
          tenantId,
          featureKey,
          base.reason ?? 'Clinic is not approved or is deactivated',
        ),
        tenantBlock: base.tenantBlock,
      };
    }

    // 2/3/3b. FREE mode, a tenant-wide admin grant and the clinic's own free
    // trial all admit every capability; there is no plan to check inclusion
    // against.
    if (
      base.allowed &&
      (base.source === AccessSource.PLATFORM_FREE_MODE ||
        base.source === AccessSource.ADMIN_FREE_ACCESS ||
        base.source === AccessSource.TENANT_TRIAL)
    ) {
      return { ...base, tenantId, featureKey };
    }

    // 4. A usable subscription grants the capability when the plan includes it
    // and it is switched on for this tenant.
    if (base.allowed && base.source === AccessSource.ACTIVE_SUBSCRIPTION) {
      // A plan-owned capability (Insurance) is the plan's binary switch and
      // nothing else: the catalog default and `feature_plans` do not apply.
      // A capability the plan includes by SELLING an allowance of it (WhatsApp,
      // via `max_whatsapp_numbers`) is on and included whatever those say; a
      // plan that sells none falls through to them unchanged.
      const planOwned = isPlanOwnedFeature(featureKey);
      const planGranted = (base.planFeatures ?? []).includes(featureKey);
      const on =
        planOwned ||
        planGranted ||
        this.isFeatureOn(featureKey, flags.get(featureKey), ctx);
      const included =
        planGranted ||
        (!planOwned && this.planIncludes(featureKey, base.planId ?? null, ctx));
      if (on && included) {
        return { ...base, tenantId, featureKey };
      }
      // A paying tenant whose plan does not cover this capability still holds
      // platform access, so a per-feature grant below can still apply — exactly
      // as it would for a tenant with no plan at all.
    }

    // 5. A super-admin per-feature grant, scoped to the toggled key and the
    // dependencies that key cannot function without.
    const grant = this.findGrant(featureKey, flags);
    if (grant) {
      return {
        allowed: true,
        tenantId,
        featureKey,
        source: AccessSource.FEATURE_OVERRIDE,
        quotaPolicy: QuotaPolicy.UNMETERED_BY_PLAN,
        grantedVia: grant,
      };
    }

    // 6. Denied.
    const denied = deniedDecision(
      tenantId,
      featureKey,
      base.allowed
        ? `Subscription does not include "${featureKey}", and no administrative grant exists`
        : (base.reason ??
            'No active subscription, free-access override, or free platform mode'),
    );
    // A usable subscription that merely lacks this capability is a different
    // refusal from "no access at all" (TE-12): flag it so the error can say so.
    return {
      ...denied,
      ...(base.lapsed ? { lapsed: true } : {}),
      ...(base.allowed ? { notInPlan: true } : {}),
    };
  }

  /**
   * Throws 403 unless the tenant may use this capability right now, and
   * returns the decision so a caller can reuse it without resolving twice.
   *
   * The client sees the friendly NO_ACTIVE_SUBSCRIPTION copy plus the access
   * source; `decision.reason` names subscription state, so it stays in
   * `internalContext` (server logs) and is never returned.
   */
  async assertAccess(
    tenantId: string,
    featureKey: FeatureKey | null = null,
    site: DenialSite = { surface: 'service', detail: 'assertAccess' },
  ): Promise<TenantAccessDecision> {
    const decision = await this.resolve(tenantId, featureKey);
    if (!decision.allowed && this.shouldBlock(decision, site)) {
      throw accessDeniedError(decision, featureKey);
    }
    return decision;
  }

  /**
   * The ONE question the usage layer asks before it caps or records anything:
   * "which plan, if any, do quotas apply against?"
   *
   *  - DENIED + blocking  -> throws NO_ACTIVE_SUBSCRIPTION (nothing is consumed);
   *  - DENIED + shadow    -> `null` (the denial is already recorded by
   *                          `shouldBlock`; the unit is admitted uncapped);
   *  - allowed, not PLAN_ENFORCED (free mode, trial, admin grant, feature
   *    grant)              -> `null` (recorded, not capped);
   *  - allowed, PLAN_ENFORCED -> the id of the subscription THIS decision was
   *    made from. The caller must load THAT row — never pick "the newest
   *    non-cancelled one" itself, which is a different selection and let a
   *    tenant this method had just refused be metered against a stale row.
   *
   * `manager` joins the caller's transaction (and, as in `resolve`, bypasses
   * the cache so a write made earlier in it is observed).
   */
  async meteringPlan(
    tenantId: string,
    manager: EntityManager | undefined,
    featureKey: string | readonly string[] | null | undefined,
    site: DenialSite,
  ): Promise<{ subscriptionId: string } | null> {
    const key = this.firstKnownKey(featureKey);
    const decision = await this.resolve(tenantId, key, manager);
    if (!decision.allowed) {
      // A lapsed paid subscription (D2) refuses consumption outright — not
      // subject to the rollout switch, which exists to observe NEW denials, not
      // to let an unpaid clinic keep spending.
      if (isBillingRestricted(decision)) {
        throw new AppError(ErrorCode.SUBSCRIPTION_GRACE_EXPIRED);
      }
      if (this.shouldBlock(decision, site)) {
        throw accessDeniedError(decision, key);
      }
      return null;
    }
    if (
      decision.quotaPolicy !== QuotaPolicy.PLAN_ENFORCED ||
      !decision.subscriptionId
    ) {
      return null;
    }
    return { subscriptionId: decision.subscriptionId };
  }

  // ─────────────────────────── Plan reconciliation ─────────────────────── //

  /**
   * The way out of one dead end: a LOCKED clinic whose usage exceeds the plan
   * it is trying to activate cannot activate it, and could not otherwise remove
   * anything. Null unless the clinic is locked for a billing reason (never for
   * its standing or a suspension), has chosen a plan (a subscription awaiting
   * payment, or a held payment) and is over that plan's effective limits.
   *
   * Read live on every call, so access closes as soon as a resource fits.
   */
  async planReconciliation(
    tenantId: string,
  ): Promise<PlanReconciliation | null> {
    if (!this.planFit) return null;
    const decision = await this.resolve(tenantId, null);
    if (decision.allowed || decision.tenantBlock) return null;
    const target = await this.reconciliationTarget(tenantId);
    if (!target) return null;
    const over = await this.planFit.exceeded(tenantId, target.plan, {
      invoiceId: target.invoiceId,
    });
    if (over.length === 0) return null;
    return { planId: target.plan.id, exceeded: over.map((r) => r.resource) };
  }

  /**
   * Whether a route that reduces any of `resources` may admit this locked
   * clinic. A feature the platform suspended for it stays closed.
   */
  async permitsPlanReconciliation(
    tenantId: string,
    resources: readonly PlanFitResourceKey[],
    featureKey: FeatureKey | null = null,
  ): Promise<boolean> {
    if (featureKey) {
      const flags = await this.featureFlags.getStates(tenantId);
      if (flags.get(featureKey)?.suspended) return false;
    }
    const found = await this.planReconciliation(tenantId);
    return !!found && resources.some((r) => found.exceeded.includes(r));
  }

  /** The plan a locked clinic has chosen, judged as its payment would be. */
  private async reconciliationTarget(
    tenantId: string,
  ): Promise<{ plan: SubscriptionPlan; invoiceId?: string } | null> {
    const current = await this.findCurrent(tenantId);
    if (!current) return null;
    const db = this.subscriptions.manager;

    const held = await findHeldPayment(db, tenantId);
    if (held && held.subscriptionId === current.id) {
      const plan = await db
        .getRepository(SubscriptionPlan)
        .findOne({ where: { id: held.planId } });
      return plan ? { plan, invoiceId: held.invoiceId } : null;
    }

    if (
      this.effective(current) !== SubscriptionStatus.PENDING_PAYMENT ||
      !current.plan
    ) {
      return null;
    }
    const open = await db.getRepository(SubscriptionInvoice).findOne({
      where: { subscription_id: current.id, status: InvoiceStatus.OPEN },
    });
    return { plan: current.plan, invoiceId: open?.id };
  }

  // ─────────────────────── Backwards-compatible shims ──────────────────── //

  /** @deprecated Call {@link resolve}. */
  async resolveAccess(
    tenantId: string,
    featureKey?: string | readonly string[],
    manager?: EntityManager,
  ): Promise<AccessDecision> {
    const d = await this.resolve(
      tenantId,
      this.firstKnownKey(featureKey),
      manager,
    );
    return {
      allowed: d.allowed,
      source: d.source,
      subscriptionId: d.subscriptionId,
      reason: d.reason,
      expiresAt: d.expiresAt,
    };
  }

  /** @deprecated Call {@link assertAccess}. */
  async assertUsable(tenantId: string, featureKey?: string): Promise<void> {
    await this.assertAccess(tenantId, this.firstKnownKey(featureKey));
  }

  /**
   * Whether PLAN QUOTAS apply — i.e. the decision's `quotaPolicy` is
   * `PLAN_ENFORCED`.
   *
   * Derived, never re-computed. Every non-subscription grant path admits a
   * tenant with no plan, and a limit cannot be enforced against a plan that
   * does not exist. A DENIED tenant is still reported as enforced (`true`) so
   * the usage layer keeps failing closed on worker and bot paths that never
   * pass through a guard.
   */
  async isEnforced(
    tenantId: string,
    manager?: EntityManager,
    featureKey?: string | readonly string[],
  ): Promise<boolean> {
    const key = this.firstKnownKey(featureKey);

    // No capability named: the tenant-wide decision. This used to be a fast path
    // that read only the mode, the free-access grant and the trial, so a clinic
    // in bad standing or with a SUSPENDED subscription, but holding an admin
    // free-access grant, was REPORTED unmetered — the opposite of the decision
    // (rules 0 and GAP-10 outrank the grant). Deriving from `resolve` keeps the
    // usage views in step with enforcement; it costs one subscription read.
    const decision = await this.resolve(tenantId, key, manager);
    // Fail closed: a DENIED tenant is reported as enforced, never unmetered.
    // The usage layer is the ONLY gate on worker and bot paths that never pass
    // through a guard, so answering "not enforced" for a refused tenant would
    // hand those paths an unlimited allowance.
    if (!decision.allowed) return true;
    return decision.quotaPolicy === QuotaPolicy.PLAN_ENFORCED;
  }

  /**
   * FND-031/T082 — the write-specific gate: false only when the tenant's paid
   * subscription has LAPSED (GRACE_EXPIRED with nothing higher-ranking — free
   * mode, an admin grant or a running trial — covering it).
   *
   * Since D2 a lapsed tenant is denied by `resolve` itself, so the enforcing
   * guards refuse it first. This stays as the answer the shadow rollout mode
   * cannot soften: the guard and the service-level billable seams ask it so a
   * lapsed clinic is refused even while a plain denial is only being logged.
   */
  async isBillableAllowed(
    tenantId: string,
    manager?: EntityManager,
  ): Promise<boolean> {
    // Derived from the ONE decision — mode, admin grant, trial and subscription
    // in their usual precedence — never re-derived: a free mode, a running
    // trial or an admin grant outranks a stale GRACE_EXPIRED subscription row,
    // and a tenant with no usable subscription at all is `resolve`'s concern.
    return !isBillingRestricted(await this.resolve(tenantId, null, manager));
  }

  /**
   * Whether the clinic's newest subscription would let it in under PAID mode —
   * rule 4 of the decision and nothing else (no mode, trial or admin grant). The
   * paid-activation command (SUB-01) asks it to find the clinics that would be
   * locked the moment enforcement starts; it shares `findCurrent`/`isUsable`
   * with `resolveBase`, so the two cannot disagree.
   */
  async holdsUsableSubscription(
    tenantId: string,
    manager?: EntityManager,
  ): Promise<boolean> {
    const subscription = await this.findCurrent(tenantId, manager);
    return !!subscription && this.isUsable(subscription);
  }

  /**
   * Whether an AUTOMATED path (an inbound partner write, an outbound event
   * delivery, a scheduled sweep — anything with no HTTP guard in front of it)
   * may act for this tenant right now.
   *
   * The same questions the HTTP and worker gates ask, answered once:
   *  - allowed → yes;
   *  - a LAPSED paid subscription (D2, {@link isBillingRestricted}) → no, and
   *    not subject to the rollout switch, exactly like the HTTP write gate;
   *  - any other denial → honours the rollout switch via {@link shouldBlock},
   *    so shadow mode records instead of refusing.
   *
   * Fails CLOSED: an unreadable decision refuses, because "we could not tell"
   * must never let an expired clinic's integration keep writing or delivering.
   */
  async permitsAutomation(
    tenantId: string,
    featureKey: FeatureKey | null,
    site: DenialSite,
  ): Promise<boolean> {
    let decision: TenantAccessDecision;
    try {
      decision = await this.resolve(tenantId, featureKey);
    } catch {
      return false;
    }
    if (decision.allowed) return true;
    if (isBillingRestricted(decision)) return false;
    return !this.shouldBlock(decision, site);
  }

  // ──────────────────────────── Private helpers ──────────────────────────── //

  /** Mode → tenant-wide admin grant → clinic free trial → usable subscription → none. */
  private async resolveBase(
    tenantId: string,
    manager?: EntityManager,
  ): Promise<BaseAccess> {
    // Rule 0 — read FIRST, in every mode. One `tenants` row also carries the
    // trial window, so this costs no extra round trip over the old trial read.
    const standing = await this.trial.getAccessState(tenantId, manager);
    if (
      !standing.exists ||
      standing.approvalStatus !== TenantApprovalStatus.APPROVED ||
      !standing.isActive
    ) {
      return {
        allowed: false,
        source: AccessSource.DENIED,
        quotaPolicy: QuotaPolicy.BLOCKED,
        reason: standing.exists
          ? `Clinic is not in good standing (approval: ${standing.approvalStatus}, active: ${standing.isActive})`
          : 'Clinic does not exist',
        tenantBlock: {
          approvalStatus: standing.approvalStatus,
          isActive: standing.isActive,
        },
      };
    }

    // Rule 0b — a platform SYSTEM tenant is not a clinic: it has no plan, no
    // subscription and no bill, so no billing rule below can describe it. The
    // only one today is the Guest Discovery tenant that hosts the patient-facing
    // ZiyaraBooking assistant. Its access used to rest on a lazily granted
    // free-access override row (`GuestSessionService.ensureDiscoveryTenant`):
    // granted once per process, its failure swallowed, never re-checked — so a
    // failed grant, a revoked/expired row or a suspended subscription row on it
    // denied `AI_ASSISTANT`, `isBillableAllowed` and the AI_TOKENS quota for
    // EVERY visitor, and the widget told patients the assistant was not
    // available. Clinics are untouched: this matches a reserved slug no clinic
    // can register (`common/tenancy/system-tenants.ts`).
    //
    // Still honoured for it: Rule 0 above (deactivating the tenant) and a
    // per-feature administrative SUSPENSION (`decide` step 1) — the platform's
    // operational kill switches, which are not billing.
    if (standing.systemTenant) {
      return {
        allowed: true,
        source: AccessSource.PLATFORM_FREE_MODE,
        quotaPolicy: QuotaPolicy.UNMETERED_PLATFORM_FREE,
      };
    }

    if (!(await this.billingMode.isPaidMode(manager))) {
      return {
        allowed: true,
        source: AccessSource.PLATFORM_FREE_MODE,
        quotaPolicy: QuotaPolicy.UNMETERED_PLATFORM_FREE,
      };
    }

    // GAP-10 — a platform SUSPENSION outranks every grant below it. "Suspend"
    // is documented as "blocks the clinic's access"; it used to only write the
    // status, which a running trial or an admin free-access override then
    // silently outranked, so the block did nothing. Read once here and reused
    // for rule 4. (FREE mode, above, still wins: there billing is not enforced.)
    const subscription = await this.findCurrent(tenantId, manager);
    if (
      subscription &&
      this.effective(subscription) === SubscriptionStatus.SUSPENDED
    ) {
      return {
        allowed: false,
        source: AccessSource.DENIED,
        quotaPolicy: QuotaPolicy.BLOCKED,
        reason: `Subscription is not active (status: ${SubscriptionStatus.SUSPENDED})`,
      };
    }

    const override = await this.overrides.getActive(tenantId, manager);
    if (override) {
      return {
        allowed: true,
        source: AccessSource.ADMIN_FREE_ACCESS,
        quotaPolicy: QuotaPolicy.UNMETERED_ADMIN_GRANT,
        expiresAt: override.ends_at,
      };
    }

    const trial = standing.trial;
    if (trial) {
      return {
        allowed: true,
        source: AccessSource.TENANT_TRIAL,
        quotaPolicy: QuotaPolicy.UNMETERED_TRIAL,
        expiresAt: trial.endsAt,
      };
    }

    if (subscription && this.isUsable(subscription)) {
      return {
        allowed: true,
        source: AccessSource.ACTIVE_SUBSCRIPTION,
        quotaPolicy: QuotaPolicy.PLAN_ENFORCED,
        subscriptionId: subscription.id,
        planId: subscription.plan?.id,
        planFeatures: planGrantedFeaturesOf(subscription.plan),
        expiresAt: subscription.ends_at,
      };
    }

    const effective = subscription ? this.effective(subscription) : null;
    return {
      allowed: false,
      source: AccessSource.DENIED,
      quotaPolicy: QuotaPolicy.BLOCKED,
      reason: subscription
        ? `Subscription is not active (status: ${effective})`
        : 'No active subscription, free-access override, or free platform mode',
      // D2: a paid subscription that has run past its grace window is a FULL
      // lock, like an ended trial. The marker lets the access-state endpoint and
      // the client tell "your subscription lapsed" from "you never subscribed".
      ...(effective === SubscriptionStatus.GRACE_EXPIRED ? { lapsed: true } : {}),
    };
  }

  /**
   * Is the capability switched on for this tenant?
   *
   * An authoritative grant turns it on; otherwise the catalog default applies.
   * Note what is NOT here: a stored `is_enabled = false` does not turn a
   * capability off — "off" is `is_suspended`, checked earlier. Overloading the
   * two is what let a cleared override silently de-provision a paying clinic.
   */
  private isFeatureOn(
    featureKey: FeatureKey,
    state: FlagState | undefined,
    ctx: AccessContext,
  ): boolean {
    if (state?.granted) return true;
    const def = ctx.defaults.get(featureKey);
    return def ?? FEATURE_REGISTRY[featureKey].defaultEnabled;
  }

  /**
   * Plan entitlement. NO `feature_plans` rows for a key means "available on
   * every plan" — the historical default, preserved so flipping the platform
   * to PAID cannot retroactively strip capabilities from paying clinics before
   * an operator has configured the matrix.
   */
  private planIncludes(
    featureKey: FeatureKey,
    planId: string | null,
    ctx: AccessContext,
  ): boolean {
    const allowed = ctx.plans.get(featureKey);
    if (!allowed || allowed.length === 0) return true;
    if (!planId) return false; // restricted, but to what we cannot tell → deny
    return allowed.includes(planId);
  }

  /**
   * One round of reads backing every capability decision for a tenant.
   *
   * Deliberately loads the WHOLE catalog rather than the one key asked about:
   * `feature_definitions` and `feature_plans` are small, bounded tables, and
   * paying two fixed queries lets `resolve` and `resolveAll` share one code
   * path. Per-key reads would have made the bulk view N times more expensive
   * and tempted a separate bulk implementation to avoid that cost.
   */
  private async loadContext(
    tenantId: string,
    manager?: EntityManager,
  ): Promise<AccessContext> {
    // A transaction NEVER reads the cache: a caller inside one may have just
    // written the flag being resolved (the super-admin toggle re-reads its own
    // write to build the audit record), and must observe it.
    if (!manager) {
      const cached = this.cache.get<AccessContext>(tenantId);
      if (cached) return cached;
    }

    const defsRepo = manager
      ? manager.getRepository(FeatureDefinition)
      : this.definitions;
    const plansRepo = manager
      ? manager.getRepository(FeaturePlan)
      : this.featurePlans;

    const [base, flags, defs, planRows] = await Promise.all([
      this.resolveBase(tenantId, manager),
      this.featureFlags.getStates(tenantId, manager),
      defsRepo.find(),
      plansRepo.find(),
    ]);

    const defaults = new Map<string, boolean>();
    for (const d of defs) defaults.set(d.feature_key, d.default_enabled);

    const plans = new Map<string, string[]>();
    for (const p of planRows) {
      plans.set(p.feature_key, [
        ...(plans.get(p.feature_key) ?? []),
        p.plan_id,
      ]);
    }

    const ctx: AccessContext = { base, flags, defaults, plans };
    if (!manager) this.cache.set(tenantId, ctx);
    return ctx;
  }

  /**
   * Find an authoritative grant covering `featureKey` — set directly on it, or
   * set on a capability that declares it as a dependency.
   *
   * The closure is what makes an override usable: enabling WhatsApp for a
   * tenant with no subscription has to make the WhatsApp inbox work, and that
   * inbox reads conversations and customer records. The closure is declared in
   * code, reviewed in PRs and surfaced in the admin UI, so every capability an
   * override opens is explicit — it never widens to anything undeclared.
   */
  private findGrant(
    featureKey: FeatureKey,
    flags: Map<string, FlagState>,
  ): GrantProvenance | null {
    if (flags.get(featureKey)?.granted) return { directly: true };

    for (const [key, state] of flags) {
      if (!state.granted || !isFeatureKey(key)) continue;
      if (grantCovers(key, featureKey)) {
        return { directly: false, viaDependencyOf: key };
      }
    }
    return null;
  }

  /** First value that is a real registry key, else null. */
  private firstKnownKey(
    featureKey?: string | readonly string[] | null,
  ): FeatureKey | null {
    if (!featureKey) return null;
    const keys = typeof featureKey === 'string' ? [featureKey] : featureKey;
    for (const k of keys) if (isFeatureKey(k)) return k;
    return null;
  }

  /**
   * The tenant's current subscription: newest non-deleted, plan loaded.
   *
   * Deliberately does NOT filter out CANCELLED — a newer cancelled row must
   * mask an older active one, or cancelling would silently fall back to a
   * stale subscription and keep granting access.
   */
  private findCurrent(
    tenantId: string,
    manager?: EntityManager,
  ): Promise<Subscription | null> {
    const repo = manager
      ? manager.getRepository(Subscription)
      : this.subscriptions;
    return repo.findOne({
      where: { tenant: { id: tenantId }, deleted_at: IsNull() },
      relations: { plan: true },
      order: { created_at: 'DESC' },
    });
  }

  /**
   * Usable (the BROAD platform-access gate) means ACTIVE, TRIAL or PAST_DUE —
   * PAST_DUE being "expired-in-grace": full capabilities, unchanged, for the
   * grace window.
   *
   * Owner decision D2 (subscription audit 2026-11-11): once the grace window has
   * run out (GRACE_EXPIRED) the clinic is FULLY locked, exactly like an ended
   * trial — no read-only mode. This used to be "usable" (FR-B007d: read access
   * preserved, billable writes refused), which left a clinic that never pays with
   * permanent read access and let writes through every route that carries only
   * `@RequireFeature`. Not usable: GRACE_EXPIRED, CANCELLED, SUSPENDED, and a
   * subscription whose first payment has not been captured yet (PENDING_PAYMENT,
   * Tap migration D2).
   */
  private isUsable(subscription: Subscription): boolean {
    const status = this.effective(subscription);
    return (
      status !== SubscriptionStatus.GRACE_EXPIRED &&
      status !== SubscriptionStatus.CANCELLED &&
      status !== SubscriptionStatus.SUSPENDED &&
      status !== SubscriptionStatus.PENDING_PAYMENT
    );
  }

  /**
   * Live-derives past the raw `status` column exactly like
   * `SubscriptionService.getEffectiveStatus`: ACTIVE/TRIAL past `ends_at`
   * reads as PAST_DUE; PAST_DUE whose grace window has elapsed reads as
   * GRACE_EXPIRED. Never a race against the background transition sweep
   * (`subscriptions.processor.ts`).
   */
  private effective(subscription: Subscription): SubscriptionStatus {
    return effectiveSubscriptionStatus(
      subscription,
      resolveGraceDays(this.config),
    );
  }
}
