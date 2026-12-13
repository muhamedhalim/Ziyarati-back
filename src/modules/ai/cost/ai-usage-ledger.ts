import { currentPeriodMonth as planMonthUtc } from '../../subscription-billing/usage-metric';

/**
 * The AI usage ledger's shared vocabulary.
 *
 * `ai_cost_entries` holds one row per provider call. Each row carries the
 * provider's own reported usage, is idempotent per operation key, and has a
 * `cost_owner`. It is the SINGLE source for every AI usage figure on every screen:
 * the clinic AI page, the clinic billing meter's breakdown, the platform AI
 * monitoring page and the platform usage dashboard. These fragments are the one
 * definition of each measure, so two screens cannot compute "tokens" in two
 * different ways.
 *
 * The plan meter (`subscription_usage.ai_tokens_used`) is the enforcement
 * counter. It is reserved before the provider call and settled afterwards to the
 * same numbers this ledger records for CLINIC rows. The two agree by
 * construction; `AiMonitoringService.reconciliation` reports any drift.
 */

export const AI_COST_OWNER = {
  /** Paid by the clinic: counts toward its plan allowance and shows on its screens. */
  CLINIC: 'CLINIC',
  /** Paid by ZiyaraTech: the public booking assistant and internal platform tooling. */
  PLATFORM: 'PLATFORM',
} as const;
export type AiCostOwner = (typeof AI_COST_OWNER)[keyof typeof AI_COST_OWNER];

/**
 * Tokens of one ledger row, the way the plan meter counts them: prompt (cached
 * reads included, as the provider reports them) + completion + embedding.
 *
 * `cached_input_tokens` is a SUBSET of `input_tokens` (OpenAI's
 * `prompt_tokens_details.cached_tokens`). Adding it again would double-count it,
 * so it is never part of this sum.
 */
export const LEDGER_TOKENS_SQL =
  '(COALESCE(input_tokens,0) + COALESCE(output_tokens,0) + COALESCE(embedding_tokens,0))';

/** Rows the clinic pays for: the plan meter and every clinic-facing figure. */
export const LEDGER_CLINIC_SQL = `cost_owner = '${AI_COST_OWNER.CLINIC}'`;

/**
 * One row per completed chat turn: the first provider round of a turn. A tool
 * loop adds rounds (rows), not turns. A turn whose usage had to be estimated
 * records a single round-0 row.
 */
export const LEDGER_TURN_SQL =
  "request_kind = 'CHAT' AND tool_loop_index = 0 AND success = true";

/** Embedding features that index the clinic's own content (as opposed to a turn's query). */
const INDEXING_FEATURES = [
  'knowledge_index',
  'training_index',
  'knowledge_reindex',
  'file_indexing',
  'file_indexing_standard',
  'kb_embedding',
  'bulk_embedding',
  'reindex',
];

/** Upgrade-estimate feature recorded by `BillingUpgradeAiEstimateService`. */
export const PLATFORM_INTERNAL_FEATURES = ['billing_upgrade_estimate'];

export const AI_USAGE_CATEGORY = {
  /** Public booking assistant on the ZiyaraTech website (platform-paid). */
  BOOKING_CHATBOT: 'BOOKING_CHATBOT',
  /** Platform-internal tooling, e.g. the super-admin upgrade estimate (platform-paid). */
  PLATFORM_INTERNAL: 'PLATFORM_INTERNAL',
  /** The clinic's WhatsApp assistant, turns and their retrieval (clinic-paid). */
  WHATSAPP: 'WHATSAPP',
  /** Indexing the clinic's knowledge and training files (clinic-paid). */
  KNOWLEDGE_INDEXING: 'KNOWLEDGE_INDEXING',
  /** The clinic dashboard assistant, API turns and their retrieval/memory (clinic-paid). */
  CLINIC_ASSISTANT: 'CLINIC_ASSISTANT',
} as const;
export type AiUsageCategory =
  (typeof AI_USAGE_CATEGORY)[keyof typeof AI_USAGE_CATEGORY];

const sqlList = (values: string[]) => values.map((v) => `'${v}'`).join(', ');

/**
 * Usage category of a ledger row, as SQL. Owner first, so a platform-paid row can
 * never be classified as a clinic category and vice versa.
 *
 * `channel` on a chat row is the TRANSPORT (`WHATSAPP`/`WEBSOCKET`/`REST`); the
 * logical channel is in `feature`. A WhatsApp turn's retrieval embedding carries
 * `channel = 'WHATSAPP'` with feature `rag_search`, so both are checked.
 */
export const LEDGER_CATEGORY_SQL = `CASE
  WHEN cost_owner = '${AI_COST_OWNER.PLATFORM}' AND feature IN (${sqlList(PLATFORM_INTERNAL_FEATURES)}) THEN '${AI_USAGE_CATEGORY.PLATFORM_INTERNAL}'
  WHEN cost_owner = '${AI_COST_OWNER.PLATFORM}' THEN '${AI_USAGE_CATEGORY.BOOKING_CHATBOT}'
  WHEN feature = 'whatsapp_chat' OR channel = 'WHATSAPP' THEN '${AI_USAGE_CATEGORY.WHATSAPP}'
  WHEN request_kind = 'EMBEDDING' AND (feature IN (${sqlList(INDEXING_FEATURES)}) OR channel = 'BATCH') THEN '${AI_USAGE_CATEGORY.KNOWLEDGE_INDEXING}'
  ELSE '${AI_USAGE_CATEGORY.CLINIC_ASSISTANT}'
END`;

/**
 * The plan month the meter enforces, as a UTC window over the ledger.
 *
 * `subscription_usage.period_month` is keyed by the UTC calendar month
 * (`currentPeriodMonth` in `usage-metric.ts`), which is what grants or refuses a
 * turn. Every figure shown NEXT TO the meter (the clinic's "this month", the
 * meter-vs-ledger drift check, the platform's "this period") must cut the ledger
 * the same way, or the two disagree for the 3 hours each month when the Saudi
 * calendar month has already turned and the UTC one has not.
 */
export function planPeriodWindow(periodMonth = planMonthUtc()): {
  periodMonth: string;
  start: Date;
  end: Date;
} {
  const [y, m] = periodMonth.split('-').map(Number);
  return {
    periodMonth,
    start: new Date(Date.UTC(y, m - 1, 1)),
    end: new Date(Date.UTC(y, m, 1)),
  };
}
