import * as fs from 'fs';
import * as path from 'path';

import { FEATURE_KEYS, FEATURE_REGISTRY, FeatureKey } from './feature-registry';

const MODULES_DIR = path.join(__dirname, '..');

/**
 * Controllers that legitimately carry NO capability annotation.
 *
 * Every entry is a decision, not an omission — which is the point of keeping
 * the list here rather than inferring it from a path pattern. Before this
 * existed, 17 clinic-facing controllers were reachable with no billing gate at
 * all (WhatsApp Embedded Signup, workflows, every integration endpoint,
 * uploads, branches) purely because nobody had added one, and nothing in the
 * build could tell that apart from a deliberate exemption.
 *
 * A clinic-facing controller does NOT belong here. Use
 * `@NoEntitlementRequired()` on the controller instead, so the decision lives
 * next to the code it governs.
 */
/**
 * Entitlement decision table for spec 014 "Clinic Platform Completion"
 * (T026A). Recorded here so every later controller task applies the same
 * decision rather than re-deriving one; each task below also carries this
 * table inline where it lands the annotation or the exemption-set entry.
 *
 * | New controller                                    | Policy                                    |
 * |----------------------------------------------------|--------------------------------------------|
 * | medical-records/clinical.controller.ts              | @RequireFeature(FeatureKey.CRM)            |
 * | crm/customer-segment.controller.ts                   | @RequireFeature(FeatureKey.CRM)            |
 * | patient-queue/patient-queue.controller.ts            | @RequireFeature(FeatureKey.APPOINTMENTS)   |
 * | waitlist/waitlist.controller.ts                      | @RequireFeature(FeatureKey.APPOINTMENTS)   |
 * | report-export/report-export.controller.ts            | @RequireFeature(FeatureKey.ANALYTICS)      |
 * | activity-log/activity-log.controller.ts              | @NoEntitlementRequired(FeatureKey.CORE_WORKSPACE) |
 * | patient-actions/patient-action.controller.ts         | PLATFORM_AND_PUBLIC_SURFACES (neither decorator — @Public(), no tenant principal) |
 * | public-booking/public-booking.controller.ts          | PLATFORM_AND_PUBLIC_SURFACES (neither decorator — @Public(), anonymous visitor) |
 * | email/unsubscribe.controller.ts                      | PLATFORM_AND_PUBLIC_SURFACES (neither decorator — must work regardless of billing state) |
 *
 * No new FeatureKey is introduced — every key above already exists in the
 * registry. The three PLATFORM_AND_PUBLIC_SURFACES rows are added to the set
 * below by the task that creates that controller file, not here, since an
 * entry naming a file that does not yet exist fails the stale-entry check.
 */
const PLATFORM_AND_PUBLIC_SURFACES = new Set([
  // Super-admin / platform-operator consoles. Tenant billing state never gates
  // a platform operator — `SubscriptionAccessGuard` bypasses principals with
  // no tenant id.
  'admin-notifications/admin-notification.controller.ts',
  'billing-upgrades/platform-billing-upgrade.controller.ts',
  'email/email-log.controller.ts',
  'payments/merchant-account-admin.controller.ts',
  'payments/payments-ops.controller.ts',
  // Tap Phase 5: the reconciliation queue — super admin only (RolesGuard), platform-wide data.
  'payments/reconciliation/platform-reconciliation.controller.ts',
  'platform/platform-specialties.controller.ts',
  // NPHIES platform operations (spec 020, T046): super admin only (RolesGuard); acts across tenants.
  'nphies/config/platform-nphies.controller.ts',
  'platform/system-setting.controller.ts',
  'platform-ai-monitoring/platform-ai-monitoring.controller.ts',
  // Super-admin list of website Contact Us leads (RolesGuard); prospects have no tenant.
  'public-contact/platform-contact-leads.controller.ts',
  'platform-dashboard/platform-dashboard.controller.ts',
  'platform-finance/platform-finance.controller.ts',
  'platform-monitoring/platform-monitoring.controller.ts',
  'platform-sales/clinic-import.controller.ts',
  'platform-sales/sales-activities.controller.ts',
  'platform-sales/sales-assignment-import.controller.ts',
  'platform-sales/sales-assignments.controller.ts',
  'platform-sales/sales-bonuses.controller.ts',
  'platform-sales/sales-employees.controller.ts',
  'platform-sales/sales-self.controller.ts',
  'platform-sales/sales-targets.controller.ts',
  'platform-staff/platform-staff.controller.ts',
  // Super-admin directory of every platform user + email change (RolesGuard, SUPER_ADMIN only); no tenant principal.
  'platform-users/platform-users.controller.ts',
  'platform-support/platform-support-actions.controller.ts',
  'platform-support/platform-support-clinic.controller.ts',
  'platform-support/platform-support-jobs.controller.ts',
  'platform-usage/platform-usage.controller.ts',
  'platform-usage/usage-report.controller.ts',
  'rbac-audit/rbac-audit.controller.ts',
  'support-tickets/platform-support-ticket.controller.ts',
  'subscription-billing/platform-billing-admin.controller.ts',
  // Super admin managing ONE clinic's subscription / trial (SUB-07) — RolesGuard, SUPER_ADMIN only.
  'subscription-billing/platform-tenant-subscription.controller.ts',
  // The one-time FREE → PAID switch (SUB-01) — RolesGuard, SUPER_ADMIN only.
  'subscription-billing/platform-paid-activation.controller.ts',
  // E-invoicing operations across clinics (spec 021): super admin only (RolesGuard, MFA step-up to switch).
  'zatca/platform/zatca-platform.controller.ts',
  'subscription-billing/platform-feature-flag.controller.ts',
  'resource-pricing/platform-resource-catalog.controller.ts',

  // Authentication and RBAC administration — reached before, or independently
  // of, any entitlement.
  'auth/auth.controller.ts',
  'auth/permissions.controller.ts',

  // The tenant's own billing surface. Gating these would strand a blocked
  // clinic with no way to see or buy a plan — the denial would have no exit.
  'subscription-billing/billing.controller.ts',
  'subscription-billing/subscription.controller.ts',
  'subscription-billing/usage.controller.ts',
  'subscription-billing/feature-flag.controller.ts',

  // `@Public()` ingress: authenticated by HMAC / provider signature / guest
  // token, with no tenant principal to resolve a decision against. The tenant's
  // entitlement is enforced downstream, at the execution seam these feed.
  'guest-chat/guest-chat.controller.ts',
  // T026A/T031 (spec 014) — authorised by the action-link token itself
  // (constant-time digest match), with no tenant principal at all to
  // resolve an entitlement against. Abuse is bounded by the T025 per-route
  // throttles, not a subscription gate.
  'patient-actions/patient-action.controller.ts',
  'public-discovery/public-discovery.controller.ts',
  // The anonymous Contact Us form: a prospective clinic has no tenant principal or subscription to evaluate;
  // abuse is bounded by the per-route throttle and a duplicate-submission window.
  'public-contact/public-contact.controller.ts',
  // The anonymous pricing catalogue (`GET /public/plans`) — what is for sale
  // is, by definition, readable by someone with no tenant and no
  // subscription. Read-only; abuse is bounded by its per-route throttle.
  'subscription-billing/public-plans.controller.ts',
  // T065-T068 (spec 014, S4) — the deterministic step-by-step counterpart to
  // the public AI booking flow. Same reasoning as guest-chat above: an
  // anonymous visitor has no tenant principal until a clinic is selected, and
  // what the flow eventually costs is metered at `AppointmentsService.create`
  // (the same write path the AI tool dispatcher uses), not gated here.
  'public-booking/public-booking.controller.ts',
  // Spec 022 — ZiyaraBooking patient surfaces. Authorised by the patient's own session
  // (`@PatientRoute()`, `request.patient`) or the OTP sign-in itself: there is no tenant principal
  // to evaluate an entitlement against. The booking confirm writes through
  // `AppointmentsService.create`, where the clinic's plan is metered, exactly like the anonymous
  // confirm above.
  'patient-auth/patient-auth.controller.ts',
  'patient-auth/patient.controller.ts',
  'patient-portal/patient-booking.controller.ts',
  // Spec 022 (US3) — the patient's own appointments. Cancel / reschedule go through the same
  // patient-action core as the signed-link page, which asks the clinic's access itself
  // (`AccessControlService.permitsAutomation` before a reschedule; cancelling always stays open).
  'patient-portal/patient-appointments.controller.ts',
  // Spec 022 (US4) — the patient's own family members: patient-side rows with no tenant at all.
  'patient-portal/dependents.controller.ts',
  // Spec 022 (US8) — the patient's own favourites, preferences, invoices and account: patient
  // principal only, every clinic row reached through the patient's own links.
  'patient-portal/favorites.controller.ts',
  'patient-portal/preferences.controller.ts',
  'patient-portal/patient-invoices.controller.ts',
  'patient-portal/account.controller.ts',
  // Spec 022 (US7, T061) — the patient's own reviews. The clinic's `FeatureKey.REVIEWS` is asked
  // in the service for the appointment's clinic (rule 4), since there is no tenant principal.
  'patient-portal/patient-reviews.controller.ts',
  // Spec 022 (T064) — describes a review link; authorised by the link token itself, like the
  // action-link page, and authorises nothing.
  'patient-actions/review-link.controller.ts',
  // Spec 022 (US5) — the super-admin listing review queue (`@Roles(SUPER_ADMIN)`), platform-wide.
  'marketplace-listing/platform-listing.controller.ts',
  // Spec 022 (T075): the campaign visit capture is anonymous (@Public()), and the platform's
  // campaign report is super admin only (RolesGuard) over aggregates across clinics.
  'attribution/public-attribution.controller.ts',
  'attribution/platform-attribution.controller.ts',
  // Spec 022 (T063) — super-admin review moderation, cross-tenant.
  'appointment/platform-reviews.controller.ts',
  'integration-platform/inbound/inbound-webhook.controller.ts',
  'notifications/notification-webhook.controller.ts',
  'payments/payment-webhook.controller.ts',
  // Tap migration Phase 4 — the patient pay page API. A patient has no tenant
  // principal to evaluate an entitlement against, and a payment must be possible
  // (and a clinic's money must reach the clinic) regardless of the clinic's own
  // billing state; the link token is the credential and abuse is bounded by the
  // per-route throttles, not a subscription gate.
  'payments/public-payment.controller.ts',
  // The Tap clinic-onboarding callback: posted by Tap, authenticated by the
  // unguessable per-session URL token, no tenant principal at all.
  'payments/tap-onboarding-callback.controller.ts',
  'whatsapp/whatsapp-webhook.controller.ts',
  // Wafeq ZATCA deliveries (spec 021): posted by the provider, authenticated by its signature over the raw
  // body. A filed document's outcome must be recorded whatever the clinic's billing state is.
  'zatca/webhooks/zatca-webhook.controller.ts',
  // Phase 11 (US7, T134/T136, spec 014) — a recipient must be able to
  // unsubscribe regardless of the clinic's billing state (see the table
  // above). Bounce/complaint feedback no longer has an HTTP endpoint: it
  // arrives through the SES → SNS → SQS consumer on the worker.
  'email/unsubscribe.controller.ts',
]);

function controllerFiles(dir: string, out: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) controllerFiles(full, out);
    else if (
      entry.name.endsWith('.controller.ts') &&
      !entry.name.endsWith('.spec.ts')
    ) {
      out.push(full);
    }
  }
  return out;
}

const relative = (file: string) =>
  path.relative(MODULES_DIR, file).split(path.sep).join('/');

/**
 * A controller's source WITHOUT comments. These checks match decorators as
 * text, so a decorator that only appears in a comment (a doc block naming
 * `@RequireFeature(...)`, a commented-out line) used to count as real and let a
 * controller with no gate pass (SUB-20, e.g. `internal-notification.controller`).
 * Stripping comments first means only code can satisfy a check.
 */
function readSource(file: string): string {
  return fs
    .readFileSync(file, 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:'"`])\/\/.*$/gm, '$1');
}

/**
 * SUB-06. `@NoEntitlementRequired(FeatureKey.CORE_WORKSPACE)` records that a
 * controller belongs to the always-on shell — it does NOT make its data free
 * after the trial ends: `NoEntitlementRequired` is metadata only and no guard
 * reads it. So every CORE_WORKSPACE controller must either carry
 * `@RequireActiveSubscription()` (closed when the clinic has no platform
 * access) or be listed here, with the reason it must stay reachable.
 */
const OPEN_WHEN_LOCKED: Record<string, string> = {
  'auth/mfa/mfa.controller.ts':
    'Sign-in security: a locked clinic must still be able to log in and manage MFA.',
  'notifications/internal/internal-notification.controller.ts':
    'A locked clinic is exactly the one that must read CLINIC_SUSPENDED / SUBSCRIPTION_ENTERED_GRACE: the inbox explains the outage, so it cannot sit behind it.',
  'tenant/tenant.controller.ts':
    'Clinic profile and settings (`tenants/me`): the lock screen and billing flow depend on it. Only `PATCH me/targets` is locked (method-level).',
  'storage/uploads.controller.ts':
    'Generic gateway restricted to verification-document types (F-43); pending clinics upload through it BEFORE they are approved, so a subscription gate would break onboarding.',
  'data-governance/data-subject-request.controller.ts':
    'A locked clinic keeps the legal duty to honour a patient data-subject request. The one deliberate exception to a full lock, narrowed by PrivacyLockPolicyGuard: only the OWNER, only privacy/requests, only for a billing lock (docs/PRIVACY-REQUESTS-LOCK-POLICY.md).',
};

/** `FeatureKey.BRANCHES` → `'branches'`; anything unrecognised → null. */
function resolveMember(expression: string): FeatureKey | null {
  const member = expression.trim().replace(/^FeatureKey\./, '');
  const value = (FeatureKey as Record<string, string>)[member];
  return value !== undefined ? (value as FeatureKey) : null;
}

/** Every `@RequireFeature(...)` argument in the tree, with its file. */
function requireFeatureArgs(files: string[]): { file: string; arg: string }[] {
  const out: { file: string; arg: string }[] = [];
  for (const file of files) {
    const src = readSource(file);
    for (const [, arg] of src.matchAll(/@RequireFeature\(([^)]*)\)/g)) {
      out.push({ file: relative(file), arg: arg.trim() });
    }
  }
  return out;
}

/** Every `@NoEntitlementRequired(...)` rationale in the tree, with its file. */
function ungatedRationales(files: string[]): { file: string; arg: string }[] {
  const out: { file: string; arg: string }[] = [];
  for (const file of files) {
    const src = readSource(file);
    for (const [, arg] of src.matchAll(/@NoEntitlementRequired\(([^)]*)\)/g)) {
      out.push({ file: relative(file), arg: arg.trim() });
    }
  }
  return out;
}

describe('every controller has an explicit entitlement policy', () => {
  const files = controllerFiles(MODULES_DIR);

  it('finds the controllers to check', () => {
    expect(files.length).toBeGreaterThan(100);
  });

  it('leaves no controller silently ungated', () => {
    const unaccounted = files.filter((file) => {
      const src = readSource(file);
      const annotated =
        src.includes('@RequireFeature(') ||
        src.includes('@NoEntitlementRequired(');
      return !annotated && !PLATFORM_AND_PUBLIC_SURFACES.has(relative(file));
    });

    expect(unaccounted.map(relative)).toEqual([]);
  });

  it('keeps the exemption list free of stale entries', () => {
    // A controller that has since been annotated (or deleted) must drop out of
    // the list, or the list slowly stops meaning anything.
    const present = new Set(files.map(relative));
    const stale = [...PLATFORM_AND_PUBLIC_SURFACES].filter((rel) => {
      if (!present.has(rel)) return true;
      const src = readSource(path.join(MODULES_DIR, rel));
      return (
        src.includes('@RequireFeature(') ||
        src.includes('@NoEntitlementRequired(')
      );
    });

    expect(stale).toEqual([]);
  });

  it('only ever names real registry keys in @RequireFeature', () => {
    // The typed decorator already makes this a compile error; this catches a
    // key smuggled in via a cast or a string literal, AND a member name that
    // compiles but no longer exists in the registry.
    const offenders = requireFeatureArgs(files)
      .filter(
        ({ arg }) => !arg.startsWith('FeatureKey.') || !resolveMember(arg),
      )
      .map(({ file, arg }) => `${file}: ${arg}`);

    expect(offenders).toEqual([]);
  });

  it('records WHY every ungated clinic-facing controller is ungated', () => {
    // A bare `@NoEntitlementRequired()` said a decision had been made but not
    // which one, so "belongs to an always-on capability" and "reached before
    // entitlement exists" were indistinguishable from each other — and from a
    // capability nobody had added to the registry. The rationale must name a
    // real always-on key or the PRE_ENTITLEMENT literal.
    const offenders = ungatedRationales(files)
      .filter(({ arg }) => {
        if (arg === `'PRE_ENTITLEMENT'` || arg === `"PRE_ENTITLEMENT"`) {
          return false;
        }
        const key = arg.startsWith('FeatureKey.') ? resolveMember(arg) : null;
        // Naming a GATEABLE key here would be a contradiction: if the capability
        // can be gated, the controller should carry `@RequireFeature` instead.
        return !key || FEATURE_REGISTRY[key].alwaysOn !== true;
      })
      .map(({ file, arg }) => `${file}: ${arg || '(no rationale)'}`);

    expect(offenders).toEqual([]);
  });

  it('closes every always-on workspace controller once the clinic has no platform access (SUB-06)', () => {
    const open = files.filter((file) => {
      const src = readSource(file);
      return (
        /@NoEntitlementRequired\(\s*FeatureKey\.CORE_WORKSPACE\s*\)/.test(src) &&
        // CLASS-level only: a single locked route (tenants/me/targets) does not close
        // the controller, whose profile/settings routes must stay reachable.
        !/^@RequireActiveSubscription\(/m.test(src)
      );
    });

    // Only the documented exceptions may stay open…
    expect(open.map(relative).sort()).toEqual(
      Object.keys(OPEN_WHEN_LOCKED).sort(),
    );
  });

  it('leaves no registry capability without a surface that uses it', () => {
    // The other direction of the same guarantee. Every key a super-admin can
    // toggle in `/platform/feature-flags` must correspond to something real:
    // either routes gate on it, or it is always-on and named as the rationale
    // for the controllers it covers. A key matching neither is a toggle that
    // does nothing — which is exactly how `@RequireFeature('ai')` came to gate
    // 10 controllers while the catalog only ever published `ai.assistant`.
    const gated = new Set(
      requireFeatureArgs(files)
        .map(({ arg }) => resolveMember(arg))
        .filter((k): k is FeatureKey => k !== null),
    );
    const documentedAlwaysOn = new Set(
      ungatedRationales(files)
        .map(({ arg }) => resolveMember(arg))
        .filter((k): k is FeatureKey => k !== null),
    );

    const orphans = FEATURE_KEYS.filter((key) => {
      const spec = FEATURE_REGISTRY[key];
      // A deprecated key is retained only so pre-existing rows still resolve;
      // it is not expected to gate anything.
      if (spec.isDeprecated) return false;
      // A service-enforced capability qualifies HOW an already-authorized
      // request executes rather than guarding a surface a caller reaches, so
      // there is no route to annotate. The flag is the author's explicit
      // assertion of where enforcement lives (see FeatureSpec.serviceEnforced)
      // — an unflagged key with no gating route is still an orphan.
      if (spec.serviceEnforced) return false;
      return spec.alwaysOn ? !documentedAlwaysOn.has(key) : !gated.has(key);
    });

    expect(orphans).toEqual([]);
  });
});

/**
 * Spec 018 T129 (OD-7): every finance controller carries BOTH a capability
 * (`@RequireFeature`) and an active-subscription gate, so a clinic whose plan
 * lacks Payments / Analytics (or whose access lapsed) cannot reach money data.
 * Listed explicitly (not inferred) so a new finance controller must be added
 * here on purpose.
 */
const FINANCE_CONTROLLERS = [
  'analytics/financial-analytics.controller.ts',
  'expenses/expenses.controller.ts',
  'finance-periods/finance-periods.controller.ts',
  'finance-periods/finance-settings.controller.ts',
  'staff/compensation/compensation.controller.ts',
  'treasury/treasury.controller.ts',
];

describe('finance controllers are entitlement-gated (spec 018 T129)', () => {
  it.each(FINANCE_CONTROLLERS)('%s has @RequireFeature and @RequireActiveSubscription', (rel) => {
    const file = path.join(MODULES_DIR, rel);
    expect(fs.existsSync(file)).toBe(true);
    const src = readSource(file);
    expect(src).toContain('@RequireFeature(FeatureKey.');
    expect(src).toContain('@RequireActiveSubscription()');
  });

  it('lists every controller that declares a finance route prefix', () => {
    const prefix = /@Controller\(\s*['"](treasury|expenses|compensation|finance\/[a-z]+|analytics\/finance)['"]/;
    const found = controllerFiles(MODULES_DIR)
      .filter((f) => prefix.test(readSource(f)))
      .map(relative)
      .sort();
    expect(found).toEqual([...FINANCE_CONTROLLERS].sort());
  });
});
