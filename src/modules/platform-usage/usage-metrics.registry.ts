/**
 * Platform-usage metric registry.
 *
 * Declares EVERY metric surfaced on the super-admin usage dashboard together with
 * where its number comes from. The dashboard never fabricates data: each metric
 * is one of three kinds —
 *
 *   • `quota`    — metered against a plan limit per billing period. Used/limit
 *                  come from `UsageService` (`subscription_usage` + plan).
 *   • `count`    — an absolute plan cap on a live-counted resource. The limit
 *                  comes from the plan (via `RESOURCE_LIMIT_MAP`); the current
 *                  count is queried live from the resource's own table.
 *   • `activity` — real usage with NO plan limit and no meaningful cap
 *                  (informational). Rendered as "unlimited/untracked".
 *
 * Since the resource-limit extension (migration 1730002000000) almost everything
 * is now quota-aware; only truly uncappable/not-integrated signals stay activity.
 *
 * `source` drives batched aggregation + drill-down. `tenantColumn` captures the
 * FK-column convention (relation FKs are camelCase `"tenantId"`; a couple of
 * tables use an explicit `tenant_id`). Limit RESOLUTION lives in `UsageService`
 * (single source of truth) — this registry only supplies counts + presentation.
 */

import { RESOURCE_COUNT_RULES } from '../subscription-billing/resource-counts';
import {
  RESOURCE_LIMIT_MAP,
  USAGE_METRIC,
  USAGE_METRIC_MAP,
} from '../subscription-billing/usage-metric';
import type { ResourceMetric } from '../subscription-billing/usage-metric';
import {
  LEDGER_CLINIC_SQL,
  LEDGER_TOKENS_SQL,
  LEDGER_TURN_SQL,
} from '../ai/cost/ai-usage-ledger';

export type MetricKind = 'quota' | 'count' | 'activity';
export type MetricUnit = 'tokens' | 'count' | 'bytes';

/**
 * Metric → its `subscription_plans` limit column (metered + count-based), the
 * ONE mapping reused wherever a metric's plan limit is needed (cell builder,
 * platform summary, upgrade recommendation). Both halves are DERIVED from the
 * Subscription Module (audit S-09): metered columns from `USAGE_METRIC_MAP`,
 * count-based ones from `RESOURCE_LIMIT_MAP`. Only the registry's own key names
 * are listed here.
 */
export const METERED_METRIC_KEYS = {
  aiTokens: USAGE_METRIC.AI_TOKENS,
  whatsappMessages: USAGE_METRIC.WHATSAPP_MESSAGES,
  appointments: USAGE_METRIC.APPOINTMENTS,
  campaigns: USAGE_METRIC.CAMPAIGNS,
  invoices: USAGE_METRIC.INVOICES,
} as const;

export const PLAN_LIMIT_COLUMN: Record<string, string> = {
  ...Object.fromEntries(
    Object.entries(METERED_METRIC_KEYS).map(([key, metric]) => [
      key,
      USAGE_METRIC_MAP[metric].limitColumn,
    ]),
  ),
  ...RESOURCE_LIMIT_MAP,
};

export interface MetricSource {
  table: string;
  tenantColumn: string;
  measure: string;
  timeColumn: string | null;
  periodColumn?: string;
  where?: string;
  tenantIsText?: boolean;
}

export interface UsageMetricDef {
  key: string;
  label: string;
  kind: MetricKind;
  unit: MetricUnit;
  /** For `quota`: the key inside `getBreakdown().metrics` (metered metrics). */
  breakdownKey?: 'aiTokens' | 'whatsappMessages' | 'appointments' | 'campaigns' | 'invoices';
  /** For `count`/`activity`: the live data source. */
  source?: MetricSource;
  /** Whether a time-series drill-down is available. */
  drilldown: boolean;
  /** True when the metric is NOT metered (its live count feeds the breakdown). */
  countable: boolean;
}

// Relation FK convention (TypeORM default): `@ManyToOne(() => Tenant)` → "tenantId".
const T = '"tenantId"';

/** The clinic's own (CLINIC-paid) AI tokens, from the usage ledger. */
const AI_LEDGER_CLINIC_TOKENS: MetricSource = {
  table: 'ai_cost_entries',
  tenantColumn: 'tenant_id',
  measure: `COALESCE(SUM(${LEDGER_TOKENS_SQL}),0)`,
  timeColumn: 'created_at',
  where: LEDGER_CLINIC_SQL,
};

/** The clinic's own (CLINIC-paid) completed AI chat turns, from the usage ledger. */
const AI_LEDGER_CLINIC_TURNS: MetricSource = {
  table: 'ai_cost_entries',
  tenantColumn: 'tenant_id',
  measure: 'COUNT(*)',
  timeColumn: 'created_at',
  where: `${LEDGER_CLINIC_SQL} AND ${LEDGER_TURN_SQL}`,
};

/**
 * The live-count source of a plan-capped resource, taken from the SAME rule the enforcement seam
 * applies (`RESOURCE_COUNT_RULES`), so the dashboard can never show a different figure than the one
 * a create is refused on.
 */
function enforcedSource(metric: ResourceMetric): MetricSource {
  const rule = RESOURCE_COUNT_RULES[metric];
  if (!rule) throw new Error(`no count rule for resource "${metric}"`);
  return {
    table: rule.table,
    tenantColumn: rule.tenantColumn,
    measure: rule.measure,
    timeColumn: rule.timeColumn,
    where: rule.where,
  };
}

export const USAGE_METRICS: Record<string, UsageMetricDef> = {
  // ── Metered quotas (subscription_usage accumulators) ─────────────────────
  aiTokens: {
    key: 'aiTokens', label: 'AI Tokens', kind: 'quota', unit: 'tokens', breakdownKey: 'aiTokens',
    drilldown: true, countable: false,
    // Drill-down charts read the AI usage ledger's CLINIC-paid rows: the rows and
    // token formula the plan meter (the headline `used`) is settled to. Not
    // `ai_usage_logs`, which also held the platform-paid booking assistant.
    source: AI_LEDGER_CLINIC_TOKENS,
  },
  whatsappMessages: {
    key: 'whatsappMessages', label: 'WhatsApp Messages', kind: 'quota', unit: 'count', breakdownKey: 'whatsappMessages',
    drilldown: true, countable: false,
    source: { table: 'messages', tenantColumn: T, measure: 'COUNT(*)', timeColumn: 'created_at', where: 'wa_message_id IS NOT NULL' },
  },
  appointments: {
    key: 'appointments', label: 'Appointments', kind: 'quota', unit: 'count', breakdownKey: 'appointments',
    drilldown: true, countable: false,
    source: { table: 'appointments', tenantColumn: T, measure: 'COUNT(*)', timeColumn: 'created_at' },
  },
  campaigns: {
    key: 'campaigns', label: 'Campaigns', kind: 'quota', unit: 'count', breakdownKey: 'campaigns',
    drilldown: true, countable: false,
    source: { table: 'campaigns', tenantColumn: T, measure: 'COUNT(*)', timeColumn: 'created_at' },
  },
  invoices: {
    key: 'invoices', label: 'Invoices', kind: 'quota', unit: 'count', breakdownKey: 'invoices',
    drilldown: true, countable: false,
    source: { table: 'invoices', tenantColumn: T, measure: 'COUNT(*)', timeColumn: 'created_at' },
  },

  // ── Count-based caps (plan limit via RESOURCE_LIMIT_MAP + live count) ─────
  aiRequests: {
    key: 'aiRequests', label: 'AI Requests', kind: 'count', unit: 'count', drilldown: true, countable: true,
    source: AI_LEDGER_CLINIC_TURNS,
  },
  branches: {
    key: 'branches', label: 'Branches', kind: 'count', unit: 'count', drilldown: false, countable: true,
    source: enforcedSource('branches'),
  },
  employees: {
    key: 'employees', label: 'Employees', kind: 'count', unit: 'count', drilldown: false, countable: true,
    source: enforcedSource('employees'),
  },
  whatsappNumbers: {
    key: 'whatsappNumbers', label: 'WhatsApp Numbers', kind: 'count', unit: 'count', drilldown: false, countable: true,
    source: enforcedSource('whatsappNumbers'),
  },
  customers: {
    key: 'customers', label: 'Active Customers', kind: 'count', unit: 'count', drilldown: true, countable: true,
    source: enforcedSource('customers'),
  },
  crmContacts: {
    key: 'crmContacts', label: 'CRM Contacts', kind: 'count', unit: 'count', drilldown: true, countable: true,
    source: { table: 'whatsapp_contacts', tenantColumn: T, measure: 'COUNT(*)', timeColumn: 'created_at' },
  },
  conversations: {
    key: 'conversations', label: 'Conversations', kind: 'count', unit: 'count', drilldown: true, countable: true,
    source: { table: 'conversations', tenantColumn: T, measure: 'COUNT(*)', timeColumn: 'created_at' },
  },
  storageBytes: {
    key: 'storageBytes', label: 'Storage Used', kind: 'count', unit: 'bytes', drilldown: true, countable: true,
    source: enforcedSource('storageBytes'),
  },
  uploadedFiles: {
    key: 'uploadedFiles', label: 'Uploaded Files', kind: 'count', unit: 'bytes', drilldown: true, countable: true,
    source: enforcedSource('uploadedFiles'),
  },
  apiCalls: {
    key: 'apiCalls', label: 'API Calls', kind: 'count', unit: 'count', drilldown: true, countable: true,
    source: { table: 'api_logs', tenantColumn: T, measure: 'COUNT(*)', timeColumn: 'created_at' },
  },
  payments: {
    key: 'payments', label: 'Payments', kind: 'count', unit: 'count', drilldown: true, countable: true,
    source: { table: 'payments', tenantColumn: T, measure: 'COUNT(*)', timeColumn: 'created_at' },
  },
  transactions: {
    key: 'transactions', label: 'Transactions', kind: 'count', unit: 'count', drilldown: true, countable: true,
    source: { table: 'transactions', tenantColumn: T, measure: 'COUNT(*)', timeColumn: 'created_at' },
  },
  emails: {
    key: 'emails', label: 'Emails', kind: 'count', unit: 'count', drilldown: true, countable: true,
    // email_logs stores tenant_id as a uuid column (matching the other FKs).
    source: { table: 'email_logs', tenantColumn: 'tenant_id', measure: 'COUNT(*)', timeColumn: 'created_at' },
  },
  knowledgeBaseFiles: {
    key: 'knowledgeBaseFiles', label: 'Knowledge Base Files', kind: 'count', unit: 'count', drilldown: true, countable: true,
    source: enforcedSource('knowledgeBaseFiles'),
  },
  trainingFiles: {
    key: 'trainingFiles', label: 'Training Files', kind: 'count', unit: 'bytes', drilldown: true, countable: true,
    source: enforcedSource('trainingFiles'),
  },
};

/** Ordered metric keys for stable dashboard rendering. */
export const USAGE_METRIC_ORDER: string[] = [
  'aiTokens',
  'aiRequests',
  'whatsappMessages',
  'appointments',
  'campaigns',
  'invoices',
  'branches',
  'employees',
  'whatsappNumbers',
  'customers',
  'crmContacts',
  'conversations',
  'storageBytes',
  'uploadedFiles',
  'apiCalls',
  'payments',
  'transactions',
  'emails',
  'knowledgeBaseFiles',
  'trainingFiles',
];
