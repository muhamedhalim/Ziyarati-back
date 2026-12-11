import { FeatureKey } from './feature-registry';

/**
 * Where a granted (or refused) access decision came from.
 *
 * The STRING VALUES are unchanged from the original `AccessSource` in
 * `platform-billing.constants.ts` — they are returned to clients in
 * `publicContext.source` and in `GET /feature-flags/effective`'s
 * `subscription.source`, and they are already written into
 * `platform_admin_audit` rows. Only the member NAMES changed, to say what the
 * source is rather than how it was implemented (`FREE_OVERRIDE` was routinely
 * confused with the per-feature override, which is a different thing entirely).
 */
export enum AccessSource {
  /** Platform-wide FREE mode — nobody is gated. */
  PLATFORM_FREE_MODE = 'platform_free_mode',
  /** A super-admin `free_access_overrides` grant: tenant-wide, time-boxed. */
  ADMIN_FREE_ACCESS = 'free_override',
  /**
   * The clinic's own running free trial (`tenants.trial_ends_at`) — the
   * automatic trial every clinic gets at its first approval, in either billing mode.
   */
  TENANT_TRIAL = 'tenant_trial',
  /** A usable paid subscription — the only source that carries plan quotas. */
  ACTIVE_SUBSCRIPTION = 'subscription',
  /** A super-admin per-feature grant via `/platform/feature-flags`. */
  FEATURE_OVERRIDE = 'feature_override',
  /** No access path resolved, or an explicit administrative suspension. */
  DENIED = 'none',
}

/**
 * How usage is treated once access has been granted.
 *
 * This is the piece that was missing: enforcement used to be a bare boolean
 * (`isEnforced`) that every caller re-interpreted, and three of them
 * re-derived it WITHOUT the feature scope — which is why a tenant admitted by
 * a feature override then hit `No active subscription found for this tenant`
 * from the usage layer. Making it an explicit part of the decision means a
 * caller can only ask "what does the policy say?", never "let me work it out
 * again".
 */
export enum QuotaPolicy {
  /** A plan exists: its limits apply (raised, never lowered, by overrides). */
  PLAN_ENFORCED = 'plan_enforced',
  /**
   * Access came from a per-feature admin grant. There is no plan, so there is
   * no limit to enforce — but usage is still RECORDED, so the platform can see
   * what an override tenant consumes instead of being blind to it.
   * Deliberately not "unlimited": infrastructure controls (rate limiting,
   * provider caps, concurrency) still apply.
   */
  UNMETERED_BY_PLAN = 'unmetered_by_plan',
  /** Platform-wide FREE mode. Recorded, not capped. */
  UNMETERED_PLATFORM_FREE = 'unmetered_platform_free',
  /** Tenant-wide super-admin free access. Recorded, not capped. */
  UNMETERED_ADMIN_GRANT = 'unmetered_admin_grant',
  /** The clinic's own free trial — no plan behind it. Recorded, not capped. */
  UNMETERED_TRIAL = 'unmetered_trial',
  /** Access refused — nothing may be consumed or recorded. */
  BLOCKED = 'blocked',
}

/** Quota policies under which no plan limit exists to compare against. */
export const UNMETERED_POLICIES: readonly QuotaPolicy[] = [
  QuotaPolicy.UNMETERED_BY_PLAN,
  QuotaPolicy.UNMETERED_PLATFORM_FREE,
  QuotaPolicy.UNMETERED_ADMIN_GRANT,
  QuotaPolicy.UNMETERED_TRIAL,
];

export function isUnmetered(policy: QuotaPolicy): boolean {
  return UNMETERED_POLICIES.includes(policy);
}

/** Why a feature-override grant applied — the key itself, or its closure. */
export interface GrantProvenance {
  /** The override was set on the feature that was asked about. */
  directly: boolean;
  /** Set on this feature instead; the asked-about key is in its closure. */
  viaDependencyOf?: FeatureKey;
}

/**
 * The single answer every protected action resolves. Nothing downstream should
 * ask "does this tenant have a subscription?" — it should ask for this and read
 * `allowed` and `quotaPolicy`.
 */
export interface TenantAccessDecision {
  allowed: boolean;
  tenantId: string;
  /** The capability that was asked about; null for a tenant-wide check. */
  featureKey: FeatureKey | null;
  source: AccessSource;
  /** Present only when `source === ACTIVE_SUBSCRIPTION`. */
  subscriptionId?: string;
  /** Present only when `source === ACTIVE_SUBSCRIPTION`. */
  planId?: string;
  /**
   * Present only when `source === ACTIVE_SUBSCRIPTION`: the capabilities the
   * deciding plan row itself switches ON (`planGrantedFeaturesOf`) — its
   * plan-owned switches (`PLAN_OWNED_FEATURES`, e.g. Insurance/NPHIES) and what
   * it includes by selling an allowance (`PLAN_ALLOWANCE_FEATURES`, e.g.
   * WhatsApp when it sells at least one number). A plan-owned capability absent
   * from this list is not in the plan, whatever the catalog default or
   * `feature_plans` say; an allowance capability absent from it falls back to
   * them.
   */
  planFeatures?: readonly FeatureKey[];
  quotaPolicy: QuotaPolicy;
  /** Present only when `source === FEATURE_OVERRIDE`. */
  grantedVia?: GrantProvenance;
  /**
   * Technical explanation for a denial. SERVER-SIDE ONLY — it names
   * subscription state, so it goes to `internalContext`/logs and never to a
   * client, which sees the friendly NO_ACTIVE_SUBSCRIPTION copy instead.
   */
  reason?: string;
  /** When the grant lapses (override end / subscription end), if bounded. */
  expiresAt?: Date | null;
  /**
   * True only on a DENIAL whose cause is a paid subscription that has run past
   * its grace window (GRACE_EXPIRED) — owner decision D2: that is a FULL lock,
   * like an ended trial, no longer the read-only state FR-B007d used to keep.
   * Absent for every other denial (never subscribed, cancelled, suspended, a
   * trial that ended), so the client and the access-state endpoint can tell
   * "your subscription lapsed" from "you have not subscribed". A running trial,
   * an admin grant or free mode outrank a lapsed row, so none of them carry it.
   */
  lapsed?: boolean;
  /**
   * Present only when access was refused because the CLINIC ITSELF is not in
   * good standing — never approved, rejected, suspended, deactivated or gone —
   * rather than because of its plan. It outranks every grant (free mode, trial,
   * admin free access, a feature grant, a paid subscription): an approval
   * decision is the platform's kill-switch and billing state must not be able
   * to defeat it. The remedy is not "choose a plan", so denial errors built
   * from it are the tenant-not-allowed 403, not NO_ACTIVE_SUBSCRIPTION.
   */
  tenantBlock?: { approvalStatus: string | null; isActive: boolean };
  /**
   * True only on a DENIED decision for a clinic that DOES hold a usable
   * subscription whose plan (or on/off switch) does not cover the asked-about
   * capability and that has no administrative grant for it (TE-12). Lets the
   * error say "upgrade your plan" instead of "you have no subscription".
   */
  notInPlan?: boolean;
}

/**
 * Whether the tenant's paid subscription has lapsed (ran past its grace
 * window), so nothing billable or outbound may run for it. The ONE statement of
 * that rule: the HTTP write gate (`isBillableAllowed`) and the automation sweeps
 * ask this of the same decision, so they cannot disagree.
 *
 * Since D2 a lapsed tenant is also DENIED outright (`allowed === false`), so the
 * guards and the worker gate normally refuse it before this is reached. It stays
 * as the explicit answer for the callers that must refuse a lapsed tenant even
 * when the rollout switch is `shadow` and a plain denial would only be logged:
 * lapsed means unpaid, not "being rolled out".
 */
export function isBillingRestricted(
  decision: Pick<TenantAccessDecision, 'lapsed'>,
): boolean {
  return decision.lapsed === true;
}

/**
 * Fail-closed constructor. Used wherever a decision cannot be resolved — an
 * unknown feature key, an unreadable tenant, an error inside the chain — so
 * "we don't know" can never be mistaken for "yes".
 */
export function deniedDecision(
  tenantId: string,
  featureKey: FeatureKey | null,
  reason: string,
): TenantAccessDecision {
  return {
    allowed: false,
    tenantId,
    featureKey,
    source: AccessSource.DENIED,
    quotaPolicy: QuotaPolicy.BLOCKED,
    reason,
  };
}
