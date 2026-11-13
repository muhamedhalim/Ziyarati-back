import type { DataSource, EntityManager } from 'typeorm';

import type { ResourceMetric } from './usage-metric';

/**
 * ONE definition of what each plan-capped resource COUNTS (subscription audit 2026-11-11,
 * usage-dashboard consistency).
 *
 * The enforcement seams (a create refused at the cap), the plan-fit check (can this clinic
 * move to a smaller plan?) and the usage dashboards (what the clinic and the platform admin
 * see) used to each count in their own way - the dashboard counted soft-deleted patients and
 * the platform bot as seats, knowledge entries included the chunks of training files, and
 * storage was a sum of sizes the client declared. A clinic could read "5 of 5" while the
 * server said "room for one more" (or the reverse).
 *
 * Every count here is the rule the enforcement seam applies; the SQL below is what the read
 * paths run, and `test/usage-consistency.e2e-spec.ts` fills each resource to its cap through
 * the real create path and asserts the dashboard and the refusal agree to the unit.
 *
 *   branches / customers   - rows not soft-deleted.
 *   employees (seats)      - users not soft-deleted, minus platform-created accounts (the AI bot
 *                            actor and the integration service account). Deactivated staff still
 *                            count: reactivation is not seat-checked.
 *   knowledgeBaseFiles     - entries the clinic wrote by hand; the chunks of a training file are
 *                            bounded by `max_training_files`.
 *   trainingFiles          - bytes of training sources (the row's server-measured size).
 *   storageBytes /
 *   uploadedFiles          - bytes the SERVER stored: the live objects of the storage ledger.
 *                            Both plan columns are byte caps over this one total.
 */
export interface ResourceCountRule {
  table: string;
  tenantColumn: string;
  /** SQL aggregate over the rows that pass `where`. */
  measure: string;
  where?: string;
  /** Column to bucket/age rows by for growth charts. */
  timeColumn: string | null;
}

/** Accounts the platform creates for itself; they are not people the clinic invited. */
export const PLATFORM_ACCOUNT_PREDICATE = `"email" NOT LIKE '%@bot.internal' AND "email" NOT LIKE 'integrations+%@service.invalid'`;

const LEDGER_LIVE = `"state" IN ('RESERVED', 'LIVE')`;

export const RESOURCE_COUNT_RULES: Partial<
  Record<ResourceMetric, ResourceCountRule>
> = {
  branches: {
    table: 'branches',
    tenantColumn: '"tenantId"',
    measure: 'COUNT(*)',
    where: '"deleted_at" IS NULL',
    timeColumn: 'created_at',
  },
  employees: {
    table: 'users',
    tenantColumn: '"tenantId"',
    measure: 'COUNT(*)',
    where: `"deleted_at" IS NULL AND ${PLATFORM_ACCOUNT_PREDICATE}`,
    timeColumn: 'created_at',
  },
  customers: {
    table: 'customers',
    tenantColumn: '"tenantId"',
    measure: 'COUNT(*)',
    where: '"deleted_at" IS NULL',
    timeColumn: 'created_at',
  },
  knowledgeBaseFiles: {
    table: 'ai_knowledge_bases',
    tenantColumn: '"tenantId"',
    measure: 'COUNT(*)',
    where: `"source_type" IS DISTINCT FROM 'training_file'`,
    timeColumn: 'created_at',
  },
  trainingFiles: {
    table: 'ai_training_files',
    tenantColumn: '"tenantId"',
    measure: 'COALESCE(SUM(file_size), 0)',
    timeColumn: 'created_at',
  },
  storageBytes: {
    table: 'tenant_storage_objects',
    tenantColumn: 'tenant_id',
    measure: 'COALESCE(SUM(size_bytes), 0)',
    where: LEDGER_LIVE,
    timeColumn: 'created_at',
  },
  uploadedFiles: {
    table: 'tenant_storage_objects',
    tenantColumn: 'tenant_id',
    measure: 'COALESCE(SUM(size_bytes), 0)',
    where: LEDGER_LIVE,
    timeColumn: 'created_at',
  },
};

/** The plan count columns the clinic can exceed by itself, mapped to the rule that counts them. */
export const PLAN_COLUMN_COUNT_METRIC: Readonly<
  Record<string, ResourceMetric>
> = {
  max_branches: 'branches',
  max_users: 'employees',
  max_customers: 'customers',
  // Storage accumulates by itself and is measured from the server-side ledger
  // (see RESOURCE_COUNT_RULES.storageBytes), so a smaller plan must not be
  // accepted while the clinic already holds more bytes than it allows.
  max_storage_bytes: 'storageBytes',
};

/** A clinic's current figure for one resource, by the shared rule. */
export async function countResource(
  db: DataSource | EntityManager,
  tenantId: string,
  metric: ResourceMetric,
): Promise<number> {
  const rule = RESOURCE_COUNT_RULES[metric];
  if (!rule) throw new Error(`no count rule for resource "${metric}"`);
  const rows: Array<{ n: string }> = await db.query(
    `SELECT ${rule.measure} AS n FROM "${rule.table}"
      WHERE ${rule.tenantColumn} = $1${rule.where ? ` AND ${rule.where}` : ''}`,
    [tenantId],
  );
  return Number(rows[0]?.n ?? 0);
}
