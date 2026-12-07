/**
 * ============================================================================
 *  PERMISSION METADATA REGISTRY  (audit / classification layer)
 * ============================================================================
 *
 * This file is the DETERMINISTIC source of truth for the *descriptive* and
 * *risk* metadata attached to each permission — the data the Access-Control
 * Audit Center reports on. It sits alongside `rbac.constants.ts` (the
 * authorization contract) and NEVER influences authorization decisions: guards
 * still key off the slug alone. Metadata here is:
 *
 *   - `risk`      — informational classification (low | medium | high | critical)
 *   - `scope`     — the layer a permission operates at (platform | tenant | …)
 *   - `deprecated`— whether the slug is being phased out (kept, not deleted)
 *   - `description` (optional) — human copy for admin dashboards
 *
 * The seeder (`permissions.seed.ts`) copies this metadata onto the persisted
 * `permissions` rows so the audit APIs can filter/sort/aggregate in SQL. Because
 * everything is derived here from a small, reviewed override set (never from
 * fragile per-request string matching), the classification is stable and
 * greppable.
 *
 * DESIGN RULES
 *   1. Unknown / unmapped permissions are NEVER silently classified high-risk.
 *      Reads default to `low`, writes/manage default to `medium`; `high` and
 *      `critical` require an explicit entry in RISK_OVERRIDES.
 *   2. Scope defaults to `tenant`; `platform` is inferred for the platform.*
 *      namespace (+ `tenants.manage`); other scopes require an override.
 *   3. `deprecated` is opt-in via DEPRECATED_SLUGS — deprecation is an explicit
 *      administrative decision, so the set is empty until one is made.
 */

import { PERMISSION, PermissionSlug } from './rbac.constants';

// ---------------------------------------------------------------------------
// Value types (persisted as plain varchars; no DB enum, matching the codebase)
// ---------------------------------------------------------------------------

export const RISK_LEVELS = ['low', 'medium', 'high', 'critical'] as const;
export type RiskLevel = (typeof RISK_LEVELS)[number];

export const PERMISSION_SCOPES = [
  'platform',
  'tenant',
  'branch',
  'system',
] as const;
export type PermissionScope = (typeof PERMISSION_SCOPES)[number];

export const PERMISSION_STATUSES = ['active', 'deprecated'] as const;
export type PermissionStatus = (typeof PERMISSION_STATUSES)[number];

/** Documented safe default when a write/manage permission has no explicit risk. */
export const DEFAULT_RISK: RiskLevel = 'medium';

// ---------------------------------------------------------------------------
// Explicit high / critical classifications (reviewed by hand)
// ---------------------------------------------------------------------------

/**
 * `critical` — irreversible, cross-tenant, or self-escalating actions. `high` —
 * destructive or money/identity-touching within a tenant. Anything not listed
 * falls back to the derived default (low for reads, medium otherwise).
 */
export const RISK_OVERRIDES: Partial<Record<PermissionSlug, RiskLevel>> = {
  // Low — mere entry to the workspace shell, not a data-access grant.
  [PERMISSION.DASHBOARD_ACCESS]: 'low',

  // Critical — platform integrity & privilege escalation
  [PERMISSION.TENANTS_MANAGE]: 'critical',
  [PERMISSION.ROLES_MANAGE]: 'critical', // can grant any permission to anyone
  [PERMISSION.USERS_MANAGE]: 'critical',
  [PERMISSION.PLATFORM_SETTINGS_MANAGE]: 'critical',
  [PERMISSION.REFUNDS_MANAGE]: 'critical', // moves money out
  [PERMISSION.TREASURY_ADJUST_APPROVE]: 'critical', // posts a balance correction
  [PERMISSION.TREASURY_OPENING_SET]: 'critical', // sets the starting point of every balance
  [PERMISSION.PLATFORM_API_KEYS_MANAGE]: 'critical', // credential issuance

  // High — destructive / financial / identity-adjacent
  [PERMISSION.SERVICES_DELETE]: 'high',
  [PERMISSION.APPOINTMENTS_MANAGE_ALL]: 'high',
  [PERMISSION.PAYMENTS_MANAGE]: 'high',
  [PERMISSION.APPOINTMENTS_PAYMENT_COLLECT]: 'high', // records money received
  [PERMISSION.SETTLEMENTS_MANAGE]: 'high',
  [PERMISSION.INVOICES_MANAGE]: 'high',
  [PERMISSION.TREASURY_MANAGE]: 'high', // bank accounts, transfers, matching
  [PERMISSION.CASH_SHIFT_MANAGE]: 'high', // closes another staff member's counted cash
  [PERMISSION.FINANCE_SETTINGS_MANAGE]: 'high', // expense limit, default bank account
  [PERMISSION.EXPENSES_MANAGE]: 'high', // pays, voids and reverses expenses (moves treasury money)
  [PERMISSION.COMPENSATION_READ]: 'high', // every doctor's pay: personal financial data
  [PERMISSION.COMPENSATION_MANAGE]: 'high', // changes what doctors earn
  [PERMISSION.COMPENSATION_PAYOUT_EXECUTE]: 'high', // pays a doctor from a treasury account
  [PERMISSION.FINANCE_PERIOD_CLOSE]: 'high', // freezes a month's figures; posts the periodic and minimum entries
  [PERMISSION.BILLING_MANAGE]: 'high',
  [PERMISSION.SUBSCRIPTION_MANAGE]: 'high',
  [PERMISSION.FEATUREFLAG_MANAGE]: 'high',
  [PERMISSION.BILLING_UPGRADE_MANAGE]: 'high', // triggers a real charge on accept

  [PERMISSION.PLATFORM_WEBHOOKS_MANAGE]: 'high',
  [PERMISSION.STAFF_MANAGE]: 'high',
  [PERMISSION.CUSTOMERS_MANAGE]: 'high',
  [PERMISSION.CRM_CUSTOMERS_MANAGE]: 'high',
  [PERMISSION.AI_MANAGE]: 'high',
  [PERMISSION.WHATSAPP_ACCOUNTS_MANAGE]: 'high',
  [PERMISSION.WHATSAPP_WEBHOOKS_MANAGE]: 'high',
  [PERMISSION.NOTIFICATION_RULES_MANAGE]: 'high',
  [PERMISSION.REPORTS_EXPORT]: 'high', // exfiltration of sensitive data

  // Platform Customer Service support-ticket family — cross-tenant read is
  // more sensitive than an ordinary tenant read (medium, not the derived
  // low); triage/reply mutate cross-tenant state (high); close is critical
  // because it is the one action reserved to super_admin alone.
  [PERMISSION.PLATFORM_SUPPORT_TICKETS_READ]: 'medium',
  [PERMISSION.PLATFORM_SUPPORT_TICKETS_TRIAGE]: 'high',
  [PERMISSION.PLATFORM_SUPPORT_TICKETS_REPLY]: 'high',
  [PERMISSION.PLATFORM_SUPPORT_TICKETS_CLOSE]: 'critical',

  // Support Operations Console diagnostics. Every read here is CROSS-TENANT,
  // so none may fall back to the derived `low` that `deriveBaseRisk` would
  // otherwise give any slug containing ".read" — same reasoning already
  // applied to PLATFORM_SUPPORT_TICKETS_READ above. The four touching
  // customer-adjacent or money-adjacent domains are `high` even though they
  // are reads, because a projection bug there discloses more than an
  // operational status would.
  [PERMISSION.PLATFORM_SUPPORT_CLINICS_READ_BASIC]: 'medium',
  [PERMISSION.PLATFORM_SUPPORT_SUBSCRIPTIONS_READ]: 'medium',
  [PERMISSION.PLATFORM_SUPPORT_FEATURES_READ]: 'medium',
  [PERMISSION.PLATFORM_SUPPORT_CLINIC_SETTINGS_READ]: 'medium',
  [PERMISSION.PLATFORM_SUPPORT_INTEGRATIONS_READ]: 'medium',
  [PERMISSION.PLATFORM_SUPPORT_JOBS_READ]: 'medium',
  [PERMISSION.PLATFORM_SUPPORT_AUDIT_READ]: 'medium',
  [PERMISSION.PLATFORM_SUPPORT_WHATSAPP_READ_DIAGNOSTICS]: 'medium',
  [PERMISSION.PLATFORM_SUPPORT_NOTIFICATIONS_READ]: 'high', // recipient identifiers
  [PERMISSION.PLATFORM_SUPPORT_APPOINTMENTS_READ_DIAGNOSTICS]: 'high', // patient-adjacent
  [PERMISSION.PLATFORM_SUPPORT_PAYMENTS_READ_DIAGNOSTICS]: 'high', // money-adjacent
  [PERMISSION.PLATFORM_SUPPORT_AI_READ_DIAGNOSTICS]: 'high', // conversation-adjacent

  // Safe actions — writes that trigger a real outbound message or a real
  // provider probe. Idempotent and destination-locked, but still `high`: they
  // cause an externally visible side effect on a clinic's behalf.
  [PERMISSION.PLATFORM_SUPPORT_NOTIFICATIONS_RETRY]: 'high',
  [PERMISSION.PLATFORM_SUPPORT_EMAIL_RESEND]: 'high',
  [PERMISSION.PLATFORM_SUPPORT_INTEGRATIONS_RECHECK]: 'medium',

  // Clinical records — health data; read is high-risk here, not the derived
  // low, because it discloses medical history rather than operational data.
  [PERMISSION.CLINICAL_RECORDS_READ]: 'high',
  [PERMISSION.CLINICAL_RECORDS_MANAGE]: 'high',
  // Nurse role — a narrower WRITE than `.manage` (NOTE/VITALS + own-entry
  // correction only), but still a write of health data, so it stays at the
  // same `high` classification as its sibling above rather than the derived
  // `medium` a bare write would otherwise get.
  [PERMISSION.CLINICAL_RECORDS_NURSING]: 'high',

  // Doctor role — writes patient PII (contact/demographics), scoped to the
  // holder's own patients. Explicit because `deriveBaseRisk` classifies EVERY
  // `_own` slug as low (correct for the read-only ones), which would understate
  // a write of personal data.
  [PERMISSION.CRM_CUSTOMERS_UPDATE_OWN]: 'medium',

  // Accountability log — a read of who-did-what across the tenant, more
  // sensitive than an ordinary operational read but not identity/money
  // touching, so medium rather than the derived low or an escalation to high.
  [PERMISSION.AUDIT_READ]: 'medium',

  // NPHIES (spec 020, T027). Claims, payments and raw message bytes carry patient insurance and
  // money data, so they are explicit; the derived default would understate the writes.
  [PERMISSION.NPHIES_READ]: 'high', // patient insurance and claim data
  [PERMISSION.NPHIES_ELIGIBILITY_RUN]: 'medium',
  [PERMISSION.NPHIES_AUTHORIZATIONS_MANAGE]: 'high',
  [PERMISSION.NPHIES_CLAIMS_SUBMIT]: 'high', // external submission of a financial claim
  [PERMISSION.NPHIES_CLAIMS_CANCEL]: 'high', // privileged write (XC)
  [PERMISSION.NPHIES_PAYMENTS_READ]: 'high', // money-adjacent
  [PERMISSION.NPHIES_PAYMENTS_CONFIRM]: 'high',
  [PERMISSION.NPHIES_SETTINGS_MANAGE]: 'high', // credentials and mappings
  [PERMISSION.NPHIES_EVIDENCE_READ]: 'critical', // exact submitted message bytes (PHI)
  [PERMISSION.PLATFORM_SUPPORT_NPHIES_READ_DIAGNOSTICS]: 'critical', // cross-tenant, reserved

  // Tax identity and e-invoicing (spec 021): the seller's tax registration.
  [PERMISSION.ZATCA_READ]: 'medium',
  [PERMISSION.ZATCA_MANAGE]: 'high',
};

// ---------------------------------------------------------------------------
// Scope overrides (default is derived; override only the exceptions)
// ---------------------------------------------------------------------------

export const SCOPE_OVERRIDES: Partial<Record<PermissionSlug, PermissionScope>> =
  {
    // The only slug that operates at the BRANCH layer rather than the tenant
    // one: holding it means "you act on the branch(es) you are assigned to",
    // and — paired with the ABSENCE of the tenant-wide `branches.update` — it
    // is what `isBranchRestricted` (rbac.constants.ts) reads to decide that a
    // principal's whole session is branch-narrowed.
    //
    // Persisted onto `permissions.scope` by the seeder, so the staff
    // Permission Preview can label the restriction from the SAME row the
    // authorization decision is derived from, instead of re-deriving it from
    // the slug string in the UI.
    [PERMISSION.BRANCHES_UPDATE_OWN]: 'branch',
  };

// ---------------------------------------------------------------------------
// Deprecated slugs (explicit administrative decision; empty until one is made)
// ---------------------------------------------------------------------------

export const DEPRECATED_SLUGS: ReadonlySet<PermissionSlug> =
  new Set<PermissionSlug>([]);

// ---------------------------------------------------------------------------
// Human descriptions (a curated subset; the rest are intentionally undescribed
// so the "missing description" audit finding surfaces real gaps to fill).
// ---------------------------------------------------------------------------

export const PERMISSION_DESCRIPTIONS: Partial<Record<PermissionSlug, string>> =
  {
    [PERMISSION.DASHBOARD_ACCESS]:
      'Entry to the clinic dashboard shell itself — grants no data access on its own; what a role can see/do once inside is governed by its other permissions.',
    [PERMISSION.TENANTS_MANAGE]:
      'Create, suspend and delete tenants (clinics). Platform-level control that spans every tenant.',
    [PERMISSION.ROLES_MANAGE]:
      'Create roles and assign permissions to them. Effectively confers the ability to grant any other permission.',
    [PERMISSION.USERS_MANAGE]:
      'Create, update and deactivate user accounts and their role assignments.',
    [PERMISSION.PLATFORM_SETTINGS_MANAGE]:
      'Change platform-wide system settings, including integration credentials and operational toggles.',
    [PERMISSION.PLATFORM_SETTINGS_READ]:
      'View platform-wide system settings (values may be redacted for secrets).',
    [PERMISSION.REFUNDS_MANAGE]:
      'Issue refunds against captured payments. Directly moves money out of the platform.',
    [PERMISSION.PAYMENTS_MANAGE]:
      'Capture, void and reconcile payments for a tenant.',
    [PERMISSION.PAYMENTS_READ]: 'View payment records and their status.',
    [PERMISSION.TREASURY_READ]:
      'View the clinic’s cash boxes, bank accounts and gateway clearing: balances, movements and reconciliation.',
    [PERMISSION.TREASURY_MANAGE]:
      'Create and archive bank accounts, move money between accounts and match movements to statements.',
    [PERMISSION.TREASURY_ADJUST_PROPOSE]:
      'Propose a correction to an account balance. It changes nothing until an approver accepts it.',
    [PERMISSION.TREASURY_ADJUST_APPROVE]:
      'Approve or reject proposed balance corrections and the calculated gateway-clearing opening balance.',
    [PERMISSION.TREASURY_OPENING_SET]:
      'Enter the opening balance of an account, once, before the first month is closed.',
    [PERMISSION.FINANCE_SETTINGS_MANAGE]:
      'Set the receptionist expense limit and the default bank account.',
    [PERMISSION.EXPENSES_READ]:
      'View the clinic’s expense register: amounts, categories, payments and history.',
    [PERMISSION.EXPENSES_CREATE]:
      'Record an expense. Without “Manage expenses” the amount is capped by the clinic’s receptionist limit and limited to the user’s own branch.',
    [PERMISSION.EXPENSES_MANAGE]:
      'Pay recorded expenses, record payee refunds, and void or reverse expenses.',
    [PERMISSION.EXPENSES_CONFIGURE]:
      'Add and archive expense categories and manage recurring expense rules.',
    [PERMISSION.CASH_CLOSE_SUBMIT]:
      'Count a branch cash box at the end of the day and submit the close. The difference is only posted after an approver accepts it.',
    [PERMISSION.CASH_SHIFT_OPERATE]:
      'Open a cash register shift on a branch cash box with the counted opening balance, and close your own shift with the counted closing balance.',
    [PERMISSION.CASH_SHIFT_READ]:
      'See open and past cash register shifts in scope: who opened them, opening and closing counts, expected balance and variance, and the cash movements of each shift.',
    [PERMISSION.CASH_SHIFT_MANAGE]:
      'Close a cash register shift opened by another staff member (for example when they left without closing it).',
    [PERMISSION.COMPENSATION_READ]:
      'View every doctor’s compensation: agreements, earned entries, balances, statements and payouts.',
    [PERMISSION.COMPENSATION_READ_OWN]:
      'View the user’s own compensation statement, earnings and payout history.',
    [PERMISSION.COMPENSATION_MANAGE]:
      'Create compensation agreement versions and record manual adjustments to a doctor’s balance.',
    [PERMISSION.COMPENSATION_PAYOUT_REQUEST]:
      'Prepare a doctor payout request. It pays nothing until the Owner executes it.',
    [PERMISSION.COMPENSATION_PAYOUT_EXECUTE]:
      'Approve and execute, or reject, doctor payout requests. Executing pays the doctor from a treasury account.',
    [PERMISSION.FINANCE_PERIOD_CLOSE]:
      'Close a finished month so its figures are frozen, and reopen the latest closed month with a reason.',
    [PERMISSION.FINANCE_ANALYTICS_READ]:
      'View the clinic’s financial analytics: sales, discounts, collections, refunds and the other figures of the Financial tab.',
    [PERMISSION.APPOINTMENTS_PAYMENT_COLLECT]:
      'Confirm that a completed visit’s consultation fee was collected at the clinic. Records a payment and counts it as a sale.',
    [PERMISSION.SETTLEMENTS_MANAGE]:
      'Generate and manage settlement batches that pay tenants their net balance.',
    [PERMISSION.INVOICES_MANAGE]: 'Create, edit and void customer invoices.',
    [PERMISSION.BILLING_MANAGE]:
      'Manage a tenant’s subscription billing and invoices.',
    [PERMISSION.SUBSCRIPTION_MANAGE]:
      'Change a tenant’s subscription plan and lifecycle.',
    [PERMISSION.PLATFORM_API_KEYS_MANAGE]:
      'Issue and revoke API keys used for programmatic platform access.',
    [PERMISSION.PLATFORM_WEBHOOKS_MANAGE]:
      'Configure outbound webhook endpoints and secrets.',
    [PERMISSION.FEATUREFLAG_MANAGE]:
      'Toggle feature flags that gate product capabilities.',
    [PERMISSION.SERVICES_DELETE]:
      'Permanently remove a bookable service from a tenant catalogue.',
    [PERMISSION.APPOINTMENTS_MANAGE_ALL]:
      'Full control over every appointment in the tenant, regardless of owner.',
    [PERMISSION.STAFF_MANAGE]:
      'Manage staff members, their profiles and employment status.',
    [PERMISSION.CUSTOMERS_MANAGE]:
      'Full control over customer records within the tenant.',
    [PERMISSION.CRM_CUSTOMERS_MANAGE]:
      'Manage CRM customer records, ownership and lifecycle.',
    [PERMISSION.AI_MANAGE]:
      'Configure the AI assistant, its agents, prompts and knowledge bases.',
    [PERMISSION.REPORTS_READ]: 'View operational and financial reports.',
    [PERMISSION.REPORTS_EXPORT]:
      'Export reports to file — a potential data-exfiltration path.',
    [PERMISSION.APPOINTMENTS_CREATE]: 'Book new appointments.',
    [PERMISSION.APPOINTMENTS_READ]: 'View any appointment in the tenant.',
    [PERMISSION.APPOINTMENTS_READ_OWN]:
      'View only the appointments the current user owns (ownership enforced in the service layer).',
    [PERMISSION.PROFILE_UPDATE_OWN]:
      'Update the current user’s own profile (ownership enforced in the service layer).',
    [PERMISSION.BRANCHES_UPDATE_OWN]:
      'Edit only the branch(es) this account is assigned to. Also marks the whole account as branch-restricted: appointments, queue, staff and activity are narrowed to those branches server-side.',
    [PERMISSION.CUSTOMERS_READ]: 'View customer records.',
    [PERMISSION.SERVICES_READ]: 'View the bookable service catalogue.',
    [PERMISSION.STAFF_READ]: 'View staff members and their profiles.',
    [PERMISSION.STAFF_READ_OWN]:
      'View only the current user’s own staff profile, weekly schedule and time-off — never another staff member’s (no id is accepted from the client on these routes).',
    [PERMISSION.STAFF_SCHEDULE_READ]:
      'View a branch’s operating hours (read-only). Does not allow browsing staff members or editing any schedule.',
    [PERMISSION.CRM_CUSTOMERS_UPDATE_OWN]:
      'Edit the contact and demographic details of patients the current user has an appointment with (ownership enforced in the service layer). Cannot create, delete, import, change consent/status flags or identity keys.',
  };

// ---------------------------------------------------------------------------
// Derivation helpers
// ---------------------------------------------------------------------------

/** Reads (and self-service) are low-risk by default; everything else medium. */
function deriveBaseRisk(slug: string): RiskLevel {
  if (
    /\.read(_own)?$/.test(slug) ||
    slug.endsWith('_own') ||
    slug.includes('.read')
  ) {
    return 'low';
  }
  return DEFAULT_RISK;
}

export function getRisk(slug: PermissionSlug): RiskLevel {
  return RISK_OVERRIDES[slug] ?? deriveBaseRisk(slug);
}

export function getScope(slug: PermissionSlug): PermissionScope {
  const override = SCOPE_OVERRIDES[slug];
  if (override) return override;
  if (slug.startsWith('platform.')) return 'platform';
  if (slug === PERMISSION.TENANTS_MANAGE) return 'platform';
  return 'tenant';
}

export function isDeprecated(slug: PermissionSlug): boolean {
  return DEPRECATED_SLUGS.has(slug);
}

export interface PermissionMetadata {
  description: string | null;
  scope: PermissionScope;
  risk: RiskLevel;
  deprecated: boolean;
}

/** Resolves the full metadata bundle for a slug (used by the seeder). */
export function getPermissionMetadata(
  slug: PermissionSlug,
): PermissionMetadata {
  return {
    description: PERMISSION_DESCRIPTIONS[slug] ?? null,
    scope: getScope(slug),
    risk: getRisk(slug),
    deprecated: isDeprecated(slug),
  };
}
