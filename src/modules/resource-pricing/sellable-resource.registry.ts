import {
  USAGE_METRIC,
  USAGE_METRIC_MAP,
  RESOURCE_LIMIT_MAP,
  UsageMetric,
  ResourceMetric,
} from '../subscription-billing/usage-metric';
import { FeatureKey, RESOURCE_LIMIT_FEATURE } from '../subscription-billing/feature-registry';

/**
 * The sellable-resource registry — Pricing Catalog plan, Phase 1.1.
 *
 * The ONLY place a paid add-on item may be declared. The catalog, ledger and
 * purchase modules (Phase 2+) read this array rather than hand-listing item
 * keys, so a sellable item can never exist without a real plan column, a
 * real feature and a real enforcement seam already wired for it —
 * `sellable-resource.registry.spec.ts` asserts all three at load time.
 *
 * Items are either:
 *   - `credit`   — a metered {@link UsageMetric} (`subscription_usage`
 *                  accumulator). Purchased units become a non-expiring
 *                  prepaid balance, spent only after the plan's monthly
 *                  allowance is exhausted (plan §9 — Phase 1.3's
 *                  `TenantMetricCreditsService`).
 *   - `capacity` — a {@link ResourceMetric} count cap on `subscription_plans`.
 *                  Purchased units are a permanent additive delta on top of
 *                  the plan limit, independent of plan changes (plan §6
 *                  decision 2 — Phase 1.3's `TenantEntitlementLedgerService`).
 *
 * A capacity item is sellable only when it is BOTH enforced
 * (`UsageService.assertResourceWithinLimit` THROWS at call time for any
 * `ResourceMetric` not in `ENFORCED_RESOURCE_LIMITS` — see that set's doc
 * comment in `feature-registry.ts` for the reviewed 7-of-15 split) and free
 * of an independent architectural blocker. As of this file only
 * `storageBytes` carries such a blocker — see its entry below.
 *
 * Phase 0.1 (already shipped) exposed the 13 previously-unwritable `max_*`
 * plan columns via the admin DTO/service. That closes the ONLY reason
 * `customers`, `uploadedFiles`, `knowledgeBaseFiles` and `trainingFiles` were
 * excluded from the plan's original "V1 ships 6" table — they are full
 * registry members here, on equal footing with the original 6. The
 * distinction was about implementation ORDER, not a permanent restriction;
 * this registry has no notion of "V1 vs V2" at all, only genuinely
 * structural blocks (`eligibility: 'blocked'`).
 *
 * The 7 reporting-only `ResourceMetric` entries (`aiRequests`,
 * `crmContacts`, `conversations`, `apiCalls`, `emails`,
 * `payments`, `transactions`) are not represented here — not even as a
 * `blocked` row. They refuse nothing at any mutation seam by deliberate,
 * reviewed design; selling one would first require adding real enforcement,
 * which is out of this registry's scope.
 *
 * Boolean feature add-ons (`whatsapp`, `campaigns`, `ai.assistant`) are a
 * structurally different kind of sale — granting one currently ALSO sets
 * `QuotaPolicy.UNMETERED_BY_PLAN` on its whole dependency closure, forever
 * (plan §10) — and are intentionally absent from this registry.
 */

export const SELLABLE_KIND = {
  CREDIT: 'credit',
  CAPACITY: 'capacity',
} as const;
export type SellableKind = (typeof SELLABLE_KIND)[keyof typeof SELLABLE_KIND];

type CreditPlanColumn = (typeof USAGE_METRIC_MAP)[UsageMetric]['limitColumn'];
type CapacityPlanColumn = (typeof RESOURCE_LIMIT_MAP)[ResourceMetric];
/** Every `subscription_plans` limit column reachable through either metric map. */
export type PlanLimitColumn = CreditPlanColumn | CapacityPlanColumn;

export type UnitLabel =
  | 'tokens_1k'
  | 'message'
  | 'appointment'
  | 'campaign'
  | 'invoice'
  | 'branch'
  | 'seat'
  | 'whatsapp_number'
  | 'customer'
  | 'knowledge_base_file'
  | 'megabyte';

/**
 * A human-readable `file.ts:Class.method` pointer at the seam that actually
 * refuses the write (capacity) or admits the increment (credit). This is
 * documentation, not a compiler-checked reference — kept honest by
 * `sellable-resource.registry.spec.ts` being the place a future call-site
 * move gets reflected.
 */
export type EnforcementSeam = string;

export interface SellableResourceSpec {
  /**
   * Catalog + ledger + purchase key. Deliberately the metric's OWN canonical
   * identifier (the `UsageMetric` value for credits, the `ResourceMetric` key
   * for capacity) rather than a second name invented for the same thing.
   */
  itemKey: string;
  kind: SellableKind;
  meteredMetric?: UsageMetric;
  resourceMetric?: ResourceMetric;
  planColumn: PlanLimitColumn;
  /**
   * True for the 3 bigint-backed plan columns (`max_ai_tokens`,
   * `max_storage_bytes`, `max_api_calls`) — pg returns these as strings.
   * Mirrors the `bigint` flag Phase 0.1 added to `PlanAdminService`'s
   * `PLAN_LIMIT_FIELDS`; `apiCalls` never appears here because it is
   * reporting-only (excluded above), so only `AI_TOKENS` and `storageBytes`
   * actually carry `true`.
   */
  isBigInt: boolean;
  feature: FeatureKey;
  unitLabel: UnitLabel;
  /**
   * Raw plan-column units per one purchasable unit. 1000 for AI tokens (the
   * "priced per 1,000, linear scaling" requirement); 1 for everything else.
   */
  unitSize: number;
  enforcement: EnforcementSeam;
  eligibility: 'sellable' | 'blocked';
  blockedReason?: string;
}

function creditItem(
  metric: UsageMetric,
  feature: FeatureKey,
  unitLabel: UnitLabel,
  unitSize: number,
  enforcement: EnforcementSeam,
): SellableResourceSpec {
  return {
    itemKey: metric,
    kind: SELLABLE_KIND.CREDIT,
    meteredMetric: metric,
    planColumn: USAGE_METRIC_MAP[metric].limitColumn,
    isBigInt: USAGE_METRIC_MAP[metric].isBigInt,
    feature,
    unitLabel,
    unitSize,
    enforcement,
    eligibility: 'sellable',
  };
}

function capacityItem(
  metric: ResourceMetric,
  unitLabel: UnitLabel,
  enforcement: EnforcementSeam,
  opts: {
    isBigInt?: boolean;
    eligibility?: 'sellable' | 'blocked';
    blockedReason?: string;
    /** Raw plan-column units per one purchasable unit — see AI_TOKENS' own doc comment. Defaults to 1 (count caps). */
    unitSize?: number;
  } = {},
): SellableResourceSpec {
  return {
    itemKey: metric,
    kind: SELLABLE_KIND.CAPACITY,
    resourceMetric: metric,
    planColumn: RESOURCE_LIMIT_MAP[metric],
    isBigInt: opts.isBigInt ?? false,
    feature: RESOURCE_LIMIT_FEATURE[metric],
    unitLabel,
    unitSize: opts.unitSize ?? 1,
    enforcement,
    eligibility: opts.eligibility ?? 'sellable',
    ...(opts.blockedReason ? { blockedReason: opts.blockedReason } : {}),
  };
}

/** Bytes per MB — the purchasable "lot" size for the three byte-denominated capacity items below. */
const BYTES_PER_MB = 1_048_576;

export const SELLABLE_RESOURCE_REGISTRY: readonly SellableResourceSpec[] = [
  // ── Credits — prepaid, non-expiring; spent only after the plan's monthly
  // allowance is exhausted (plan §9) ─────────────────────────────────────
  creditItem(
    USAGE_METRIC.AI_TOKENS,
    FeatureKey.AI_ASSISTANT,
    'tokens_1k',
    1000,
    'ai/ai-execution.service.ts:AiExecutionService.sendMessage:256 / streamMessage:1100 (admission via UsageService.incrementIfWithinLimit)',
  ),
  creditItem(
    USAGE_METRIC.WHATSAPP_MESSAGES,
    FeatureKey.WHATSAPP,
    'message',
    1,
    'whatsapp/whatsapp-messaging.service.ts:85 + whatsapp/whatsapp-execution.service.ts:204 (via UsageService.incrementIfWithinLimit)',
  ),
  creditItem(
    USAGE_METRIC.APPOINTMENTS,
    FeatureKey.APPOINTMENTS,
    'appointment',
    1,
    'appointment/appointment.service.ts:351 (via UsageService.incrementIfWithinLimit)',
  ),
  creditItem(
    USAGE_METRIC.CAMPAIGNS,
    FeatureKey.CAMPAIGNS,
    'campaign',
    1,
    'campaigns/campaign.service.ts:64 (via UsageService.incrementIfWithinLimit)',
  ),
  creditItem(
    USAGE_METRIC.INVOICES,
    FeatureKey.PAYMENTS,
    'invoice',
    1,
    'payments/invoice-meter.ts:consumeInvoiceUnit, from InvoiceService.create and VisitCheckoutService (via UsageService.incrementIfWithinLimit)',
  ),

  // ── Capacity — permanent additive deltas, independent of the plan
  // (plan §6 decision 2) ──────────────────────────────────────────────────
  capacityItem(
    'branches',
    'branch',
    'tenant/branch.service.ts:60 (via UsageService.assertCountWithinLimit)',
  ),
  capacityItem(
    'employees',
    'seat',
    'staff/staff.service.ts:412 + auth/auth.service.ts:235 (via UsageService.assertUserSeatWithinLimit)',
  ),
  capacityItem(
    'whatsappNumbers',
    'whatsapp_number',
    'whatsapp/whatsapp-account.service.ts:create + whatsapp/meta/meta-embedded-signup.service.ts:persist (via UsageService.withCountCap)',
  ),
  capacityItem(
    'customers',
    'customer',
    'crm/customer.service.ts:49 (via UsageService.assertResourceWithinLimit)',
  ),
  capacityItem(
    'uploadedFiles',
    'megabyte',
    'platform/file-upload.service.ts:78 (via UsageService.assertResourceWithinLimit)',
    { isBigInt: true, unitSize: BYTES_PER_MB },
  ),
  capacityItem(
    'knowledgeBaseFiles',
    'knowledge_base_file',
    'ai/ai-knowledge-base.service.ts:44 (via UsageService.assertResourceWithinLimit)',
  ),
  capacityItem(
    'trainingFiles',
    'megabyte',
    'ai/ai-training-file.service.ts:64 (via UsageService.assertResourceWithinLimit)',
    { isBigInt: true, unitSize: BYTES_PER_MB },
  ),
  capacityItem(
    'storageBytes',
    'megabyte',
    'platform/file-upload.service.ts:84 (via UsageService.assertResourceWithinLimit)',
    {
      isBigInt: true,
      unitSize: BYTES_PER_MB,
      eligibility: 'blocked',
      // The ORIGINAL blocker (client-claimed `file_uploads.file_size`, unmetered
      // bucket) was closed by SUB-09: usage is now the server-measured storage
      // ledger (`tenant_storage_objects` / `tenant_storage_usage`). Storage stays
      // blocked only until the owner makes the pricing decision the 2026-11-18
      // add-on audit asked for (exempt system files count toward the total,
      // versioned-bucket bytes do not, reconciliation is operator-run only).
      blockedReason:
        'storage pricing is pending a product decision — usage is server-measured by the storage ledger, but what a clinic is billed for has not been agreed yet.',
    },
  ),
];

export const SELLABLE_ITEM_KEYS: readonly string[] = SELLABLE_RESOURCE_REGISTRY.map(
  (r) => r.itemKey,
);

export function findSellableResource(itemKey: string): SellableResourceSpec | undefined {
  return SELLABLE_RESOURCE_REGISTRY.find((r) => r.itemKey === itemKey);
}

// ── Offered add-ons (2026-11-18 add-on reorganisation) ─────────────────────

/**
 * The ONLY add-on types the platform sells and the admin Pricing page shows —
 * fixed in code, never created or deleted by an admin. The registry above
 * still describes every TECHNICALLY sellable resource (trial-usage reporting
 * reads it); this list is the COMMERCIAL subset. Catalog rows for registry
 * items outside it (WhatsApp messages, customers, uploaded files, knowledge
 * files, training files) are kept for history but never listed, activated,
 * packaged or purchased.
 */
export const OFFERED_ADDON_ITEM_KEYS = [
  USAGE_METRIC.AI_TOKENS,
  USAGE_METRIC.APPOINTMENTS,
  'branches',
  USAGE_METRIC.CAMPAIGNS,
  'employees',
  USAGE_METRIC.INVOICES,
  'storageBytes',
  'whatsappNumbers',
] as const;
export type OfferedAddonItemKey = (typeof OFFERED_ADDON_ITEM_KEYS)[number];

export function isOfferedAddon(itemKey: string): itemKey is OfferedAddonItemKey {
  return (OFFERED_ADDON_ITEM_KEYS as readonly string[]).includes(itemKey);
}

/** Bytes per GB — storage packages are sold in whole gigabytes. */
export const BYTES_PER_GB = 1_073_741_824;

/**
 * What one unit of a package's `quantity` means, per add-on: the admin types
 * "50,000" AI credits (tokens), "5" branches, "100" GB of storage. The raw
 * plan-column units a package grants are `quantity × rawUnitsPerQuantity` —
 * this is a UNIT conversion, never a price calculation (a package's price is
 * the admin's total, never derived from its quantity).
 */
export const ADDON_PACKAGE_UNIT: Record<
  OfferedAddonItemKey,
  {
    unit:
      | 'token'
      | 'appointment'
      | 'branch'
      | 'campaign'
      | 'seat'
      | 'invoice'
      | 'gigabyte'
      | 'whatsapp_number';
    rawUnitsPerQuantity: number;
  }
> = {
  [USAGE_METRIC.AI_TOKENS]: { unit: 'token', rawUnitsPerQuantity: 1 },
  [USAGE_METRIC.APPOINTMENTS]: { unit: 'appointment', rawUnitsPerQuantity: 1 },
  branches: { unit: 'branch', rawUnitsPerQuantity: 1 },
  [USAGE_METRIC.CAMPAIGNS]: { unit: 'campaign', rawUnitsPerQuantity: 1 },
  employees: { unit: 'seat', rawUnitsPerQuantity: 1 },
  [USAGE_METRIC.INVOICES]: { unit: 'invoice', rawUnitsPerQuantity: 1 },
  storageBytes: { unit: 'gigabyte', rawUnitsPerQuantity: BYTES_PER_GB },
  whatsappNumbers: { unit: 'whatsapp_number', rawUnitsPerQuantity: 1 },
};
