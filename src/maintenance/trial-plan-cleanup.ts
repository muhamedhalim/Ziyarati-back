/**
 * One-time cleanup of DEMO trial subscription plans and everything that hangs off them.
 *
 * Not a migration on purpose: a migration runs by itself on every deploy, including production,
 * and "delete these plans" must never be something a deploy does. This is run by hand
 * (`npm run trial-plans:cleanup`), is a DRY RUN unless `--apply` is given, and runs in ONE
 * transaction either way (a dry run executes every delete and then rolls back, so the printed
 * counts are exact).
 *
 * WHAT POINTS AT A PLAN (verified against the migrated schema, not assumed):
 *   subscriptions."planId"            FK, NO ACTION
 *   subscriptions.pending_plan_id     FK, SET NULL
 *   subscription_invoices.target_plan_id   uuid, NO FK
 *   feature_plans.plan_id             uuid, NO FK
 * and, through a subscription:
 *   subscription_invoices.subscription_id  varchar, NO FK  ->  subscription_invoice_lines (CASCADE)
 *   subscription_usage.subscription_id     varchar, NO FK
 *   trial_engagement_messages / trial_feedback             FK, CASCADE
 *   tenant_payment_methods.source_invoice_id               uuid, NO FK (a clinic's saved card)
 * No CASCADE is relied on for the delete order: every table is deleted explicitly, children first,
 * so each count in the report is real.
 *
 * NEVER TOUCHED: tenants (the clinic-level automatic trial lives in tenants.trial_*), users,
 * customers/patients, appointments, branches, the patient-billing `payments`/`invoices` tables
 * (a separate money stream), saved cards (only their `source_invoice_id` pointer is cleared),
 * and `audit_logs` (history of who did what; its entity_id may name a deleted row by design).
 *
 * WHAT COUNTS AS PROVABLY DEMO. Status is never evidence (an ACTIVE subscription proves nothing),
 * and neither is the absence of an invoice. A plan is deleted only when the operator selected it
 * AND nothing attached to it shows real money or belongs to something that is not being deleted:
 *   REAL_MONEY_INVOICE        an invoice from a real gateway (provider not stub/noop, including a
 *                             legacy NULL provider) that is PAID/REFUNDED or carries a charge,
 *                             refund or webhook reference
 *   RECONCILIATION_EXCEPTION  a payment-reconciliation exception names one of its charge ids
 *   SCHEDULED_FROM_OTHER_PLAN a subscription on a plan that is staying (or on no plan at all) has
 *                             this plan as its scheduled next plan
 *   INVOICE_OF_OTHER_SUBSCRIPTION an invoice bills this plan for a subscription that is staying
 * A plan with any blocker is HELD WHOLE: not one of its rows is deleted, and the report says why.
 */
import type { EntityManager } from 'typeorm';

/** Anything with the `query(sql, params)` of an EntityManager / pg client. */
export interface Db {
  query(sql: string, params?: unknown[]): Promise<any>;
}

/** Providers whose invoices never moved real money. */
export const DEMO_PROVIDERS = ['stub', 'noop'] as const;

export type BlockerCode =
  | 'PLAN_NOT_FOUND'
  | 'REAL_MONEY_INVOICE'
  | 'RECONCILIATION_EXCEPTION'
  | 'SCHEDULED_FROM_OTHER_PLAN'
  | 'INVOICE_OF_OTHER_SUBSCRIPTION';

export interface Blocker {
  code: BlockerCode;
  count: number;
}

export interface PlanVerdict {
  id: string;
  name: string | null;
  verdict: 'DELETE' | 'HELD';
  blockers: Blocker[];
}

export interface TrialCandidate {
  id: string;
  name: string;
  price: string;
  isActive: boolean;
  archived: boolean;
  /** Why discovery flagged it — a hint for the operator, never a deletion criterion. */
  reasons: string[];
  subscriptions: number;
}

export type Counts = Record<string, number>;

export interface CleanupReport {
  applied: boolean;
  database: string;
  selected: string[];
  plans: PlanVerdict[];
  before: Counts;
  after: Counts;
  /** Rows removed per table (before - after, taken from the delete statements themselves). */
  deleted: Counts;
  /** What was kept and why. */
  retained: {
    heldPlans: PlanVerdict[];
    savedCardPointersCleared: number;
    featureRestrictionsKept: number;
    protectedTablesUnchanged: boolean;
  };
  /** Rows still pointing at something just deleted. Must all be zero. */
  orphans: Counts;
}

/** Tables whose row counts are reported and compared. */
const CLEANUP_TABLES = [
  'subscription_plans',
  'subscriptions',
  'subscription_invoices',
  'subscription_invoice_lines',
  'subscription_usage',
  'trial_engagement_messages',
  'trial_feedback',
  'feature_plans',
] as const;

/** Tables that must come out of the run with EXACTLY the counts they went in with. */
const PROTECTED_TABLES = [
  'tenants',
  'users',
  'customers',
  'patients',
  'appointments',
  'branches',
  'tenant_payment_methods',
  'audit_logs',
  'payments',
  'invoices',
] as const;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** SQL predicate: this invoice shows real money (alias `i`). */
const REAL_EVIDENCE = `
  (i.provider IS NULL OR lower(i.provider) <> ALL($DEMO::text[]))
  AND (i.status IN ('PAID','REFUNDED')
       OR i.provider_reference IS NOT NULL OR i.checkout_charge_id IS NOT NULL
       OR i.refund_reference IS NOT NULL OR i.webhook_event_id IS NOT NULL)`;

async function existingTables(db: Db, names: readonly string[]) {
  const rows: Array<{ table_name: string }> = await db.query(
    `SELECT table_name FROM information_schema.tables
      WHERE table_schema = 'public' AND table_name = ANY($1::text[])`,
    [names],
  );
  return rows.map((r) => r.table_name);
}

async function countTables(db: Db, tables: readonly string[]): Promise<Counts> {
  const present = await existingTables(db, tables);
  const out: Counts = {};
  for (const t of present) {
    // `t` comes from the fixed lists above, filtered through information_schema.
    const [row] = await db.query(`SELECT count(*)::int AS n FROM "${t}"`);
    out[t] = row.n;
  }
  return out;
}

/**
 * Read-only: plans that LOOK like trial/demo plans, so the operator can pick ids. Deletion never
 * uses this list; it uses the ids the operator passes.
 */
export async function discoverTrialCandidates(
  db: Db,
): Promise<TrialCandidate[]> {
  const rows: Array<Record<string, any>> = await db.query(`
    SELECT p.id, p.name, p.price::text AS price, p.is_active, (p.deleted_at IS NOT NULL) AS archived,
      count(s.id)::int AS subscriptions,
      (count(s.id) > 0 AND bool_and(s.status::text = 'TRIAL')) AS only_trial_subs
    FROM subscription_plans p
    LEFT JOIN subscriptions s ON s."planId" = p.id
    GROUP BY p.id
    ORDER BY p.name`);
  const out: TrialCandidate[] = [];
  for (const r of rows) {
    const reasons: string[] = [];
    if (/trial|demo|test|تجريب/i.test(r.name)) reasons.push('name');
    if (Number(r.price) === 0) reasons.push('price 0');
    if (r.only_trial_subs) reasons.push('only TRIAL subscriptions');
    if (reasons.length) {
      out.push({
        id: r.id,
        name: r.name,
        price: r.price,
        isActive: r.is_active,
        archived: r.archived,
        reasons,
        subscriptions: r.subscriptions,
      });
    }
  }
  return out;
}

/** Resolves `--name-pattern` to plan ids (a case-insensitive regex on the plan name). */
export async function planIdsByNamePattern(
  db: Db,
  pattern: string,
): Promise<string[]> {
  const rows: Array<{ id: string }> = await db.query(
    `SELECT id FROM subscription_plans WHERE name ~* $1`,
    [pattern],
  );
  return rows.map((r) => r.id);
}

interface Analysis {
  verdicts: PlanVerdict[];
  deletable: string[];
}

/** Blockers for ONE plan, judged against the set `keepOut` of plans that are going away. */
async function blockersFor(
  db: Db,
  planId: string,
  going: string[],
): Promise<Blocker[]> {
  const demo = [...DEMO_PROVIDERS];
  const scope = `(i."subscription_id" IN (SELECT s.id::text FROM subscriptions s WHERE s."planId" = $1)
                  OR i.target_plan_id = $1)`;
  const real = REAL_EVIDENCE.replace('$DEMO', '$2');

  const [realInv] = await db.query(
    `SELECT count(*)::int AS n FROM subscription_invoices i WHERE ${scope} AND ${real}`,
    [planId, demo],
  );
  const [recon] = await db.query(
    `SELECT count(DISTINCT e.id)::int AS n
       FROM payment_reconciliation_exceptions e
       JOIN subscription_invoices i ON ${scope}
      WHERE e.provider_object_id IN (i.provider_reference, i.checkout_charge_id, i.refund_reference)
         OR e.details::text ILIKE '%' || i.id::text || '%'`,
    [planId],
  );
  // `planId` is nullable: `<> ALL` (like NOT IN) is NULL, not TRUE, for a subscription with no
  // current plan, which would drop it from the count and let the delete erase its schedule.
  const [pending] = await db.query(
    `SELECT count(*)::int AS n FROM subscriptions s
      WHERE s.pending_plan_id = $1 AND (s."planId" = ANY($2::uuid[])) IS NOT TRUE`,
    [planId, going],
  );
  const [foreign] = await db.query(
    `SELECT count(*)::int AS n FROM subscription_invoices i
      WHERE i.target_plan_id = $1
        AND NOT EXISTS (SELECT 1 FROM subscriptions s
                         WHERE s.id::text = i."subscription_id" AND s."planId" = ANY($2::uuid[]))`,
    [planId, going],
  );

  const out: Blocker[] = [];
  if (realInv.n) out.push({ code: 'REAL_MONEY_INVOICE', count: realInv.n });
  if (recon.n) out.push({ code: 'RECONCILIATION_EXCEPTION', count: recon.n });
  if (pending.n)
    out.push({ code: 'SCHEDULED_FROM_OTHER_PLAN', count: pending.n });
  if (foreign.n)
    out.push({ code: 'INVOICE_OF_OTHER_SUBSCRIPTION', count: foreign.n });
  return out;
}

/**
 * Decides, to a fixed point, which selected plans may go. Holding one plan can make another's
 * cross-references point at a plan that stays, so the check repeats until nothing changes.
 */
export async function analysePlans(
  db: Db,
  selected: string[],
): Promise<Analysis> {
  const found: Array<{ id: string; name: string }> = await db.query(
    `SELECT id, name FROM subscription_plans WHERE id = ANY($1::uuid[])`,
    [selected],
  );
  const names = new Map(found.map((p) => [p.id, p.name]));
  const verdicts = new Map<string, PlanVerdict>();
  for (const id of selected) {
    verdicts.set(id, {
      id,
      name: names.get(id) ?? null,
      verdict: names.has(id) ? 'DELETE' : 'HELD',
      blockers: names.has(id) ? [] : [{ code: 'PLAN_NOT_FOUND', count: 1 }],
    });
  }

  let going = selected.filter((id) => names.has(id));
  for (;;) {
    const held: string[] = [];
    for (const id of going) {
      const blockers = await blockersFor(db, id, going);
      if (blockers.length) {
        verdicts.set(id, {
          id,
          name: names.get(id) ?? null,
          verdict: 'HELD',
          blockers,
        });
        held.push(id);
      }
    }
    if (!held.length) break;
    going = going.filter((id) => !held.includes(id));
  }
  return { verdicts: [...verdicts.values()], deletable: going };
}

async function del(db: Db, sql: string, params: unknown[]): Promise<number> {
  const rows: Array<{ n: number }> = await db.query(
    `WITH d AS (${sql} RETURNING 1) SELECT count(*)::int AS n FROM d`,
    params,
  );
  return rows[0].n;
}

/** Rows that still point at an id this run deleted. Every value must be 0. */
async function orphanChecks(
  db: Db,
  planIds: string[],
  subIds: string[],
  invoiceIds: string[],
): Promise<Counts> {
  const one = async (sql: string, p: unknown[]) =>
    (await db.query(sql, p))[0].n as number;
  return {
    subscriptions_to_deleted_plans: await one(
      `SELECT count(*)::int n FROM subscriptions WHERE "planId" = ANY($1::uuid[]) OR pending_plan_id = ANY($1::uuid[])`,
      [planIds],
    ),
    invoices_to_deleted_plans_or_subscriptions: await one(
      `SELECT count(*)::int n FROM subscription_invoices
        WHERE target_plan_id = ANY($1::uuid[]) OR subscription_id = ANY($2::text[]) OR id = ANY($3::uuid[])`,
      [planIds, subIds, invoiceIds],
    ),
    invoice_lines_to_deleted_invoices: await one(
      `SELECT count(*)::int n FROM subscription_invoice_lines WHERE invoice_id = ANY($1::uuid[])`,
      [invoiceIds],
    ),
    usage_to_deleted_subscriptions: await one(
      `SELECT count(*)::int n FROM subscription_usage WHERE subscription_id = ANY($1::text[])`,
      [subIds],
    ),
    trial_rows_to_deleted_subscriptions: await one(
      `SELECT ((SELECT count(*) FROM trial_engagement_messages WHERE subscription_id = ANY($1::uuid[]))
             + (SELECT count(*) FROM trial_feedback WHERE subscription_id = ANY($1::uuid[])))::int n`,
      [subIds],
    ),
    saved_cards_pointing_at_deleted_invoices: await one(
      `SELECT count(*)::int n FROM tenant_payment_methods WHERE source_invoice_id = ANY($1::uuid[])`,
      [invoiceIds],
    ),
    plans_still_present: await one(
      `SELECT count(*)::int n FROM subscription_plans WHERE id = ANY($1::uuid[])`,
      [planIds],
    ),
  };
}

export interface CleanupOptions {
  planIds: string[];
  /** false = run everything, then roll back (the default). */
  apply: boolean;
  database?: string;
}

/**
 * Runs inside the caller's transaction (`runInTransaction` wraps it). Throws to roll back.
 * On a dry run the caller rolls back after reading the report.
 */
export async function cleanupInTransaction(
  db: Db,
  opts: CleanupOptions,
): Promise<CleanupReport> {
  const selected = [...new Set(opts.planIds)];
  for (const id of selected) {
    if (!UUID.test(id)) throw new Error(`"${id}" is not a plan id`);
  }
  if (!selected.length) throw new Error('No plans selected.');

  // Freeze the selected plans so a concurrent subscribe cannot attach to one mid-run.
  await db.query(
    `SELECT id FROM subscription_plans WHERE id = ANY($1::uuid[]) FOR UPDATE`,
    [selected],
  );

  const protectedBefore = await countTables(db, PROTECTED_TABLES);
  const before = await countTables(db, CLEANUP_TABLES);
  const { verdicts, deletable } = await analysePlans(db, selected);

  const deleted: Counts = {};
  let cards = 0;
  let orphans: Counts = {};
  let featureKept = 0;

  if (deletable.length) {
    const subIds: string[] = (
      await db.query(
        `SELECT id FROM subscriptions WHERE "planId" = ANY($1::uuid[])`,
        [deletable],
      )
    ).map((r: { id: string }) => r.id);
    const invoiceIds: string[] = (
      await db.query(
        `SELECT id FROM subscription_invoices
          WHERE subscription_id = ANY($1::text[]) OR target_plan_id = ANY($2::uuid[])`,
        [subIds, deletable],
      )
    ).map((r: { id: string }) => r.id);

    // Children first. Saved cards are the CLINIC's: only the pointer to the demo invoice goes.
    cards = await del(
      db,
      `UPDATE tenant_payment_methods SET source_invoice_id = NULL WHERE source_invoice_id = ANY($1::uuid[])`,
      [invoiceIds],
    );
    deleted.subscription_invoice_lines = await del(
      db,
      `DELETE FROM subscription_invoice_lines WHERE invoice_id = ANY($1::uuid[])`,
      [invoiceIds],
    );
    deleted.subscription_invoices = await del(
      db,
      `DELETE FROM subscription_invoices WHERE id = ANY($1::uuid[])`,
      [invoiceIds],
    );
    deleted.subscription_usage = await del(
      db,
      `DELETE FROM subscription_usage WHERE subscription_id = ANY($1::text[])`,
      [subIds],
    );
    deleted.trial_engagement_messages = await del(
      db,
      `DELETE FROM trial_engagement_messages WHERE subscription_id = ANY($1::uuid[])`,
      [subIds],
    );
    deleted.trial_feedback = await del(
      db,
      `DELETE FROM trial_feedback WHERE subscription_id = ANY($1::uuid[])`,
      [subIds],
    );
    deleted.subscriptions = await del(
      db,
      `DELETE FROM subscriptions WHERE id = ANY($1::uuid[])`,
      [subIds],
    );
    // A feature restricted ONLY to a deleted plan keeps its row: dropping it would turn
    // "restricted" into "available on every plan". Features that list other plans lose this one.
    deleted.feature_plans = await del(
      db,
      `DELETE FROM feature_plans fp
        WHERE fp.plan_id = ANY($1::uuid[])
          AND EXISTS (SELECT 1 FROM feature_plans o
                       WHERE o.feature_key = fp.feature_key AND o.plan_id <> ALL($1::uuid[]))`,
      [deletable],
    );
    deleted.subscription_plans = await del(
      db,
      `DELETE FROM subscription_plans WHERE id = ANY($1::uuid[])`,
      [deletable],
    );

    orphans = await orphanChecks(db, deletable, subIds, invoiceIds);
    featureKept = (
      await db.query(
        `SELECT count(*)::int n FROM feature_plans WHERE plan_id = ANY($1::uuid[])`,
        [deletable],
      )
    )[0].n;
  }

  const after = await countTables(db, CLEANUP_TABLES);
  const protectedAfter = await countTables(db, PROTECTED_TABLES);
  const unchanged = PROTECTED_TABLES.every(
    (t) => protectedBefore[t] === protectedAfter[t],
  );
  // Fail closed: any of these means the run is wrong, so the transaction must not commit.
  if (!unchanged) {
    throw new Error(
      `Protected tables changed (before ${JSON.stringify(protectedBefore)}, after ${JSON.stringify(protectedAfter)}). Rolled back.`,
    );
  }
  const badOrphans = Object.entries(orphans).filter(([, n]) => n !== 0);
  if (badOrphans.length) {
    throw new Error(
      `Orphan records would remain: ${JSON.stringify(badOrphans)}. Rolled back.`,
    );
  }

  return {
    applied: opts.apply,
    database: opts.database ?? '',
    selected,
    plans: verdicts,
    before,
    after,
    deleted,
    retained: {
      heldPlans: verdicts.filter((v) => v.verdict === 'HELD'),
      savedCardPointersCleared: cards,
      featureRestrictionsKept: featureKept,
      protectedTablesUnchanged: unchanged,
    },
    orphans,
  };
}

/** Thrown inside the transaction on a dry run so TypeORM rolls it back, carrying the report. */
class DryRunRollback extends Error {
  constructor(readonly report: CleanupReport) {
    super('dry run: rolled back');
  }
}

/**
 * Isolation of the cleanup transaction. The protected-table guard compares whole-table counts
 * taken before and after the deletes; it must see what THIS run changed and nothing else.
 * Under READ COMMITTED every statement takes a fresh snapshot, so a clinic signing up (or any
 * other session committing) between the two counts made a correct run fail closed. REPEATABLE
 * READ gives every statement the transaction's one snapshot plus its own writes, so a difference
 * can only come from this run. A concurrent write to a row this run also writes fails it with a
 * serialization error, which rolls back like any other failure.
 */
export const CLEANUP_ISOLATION = 'REPEATABLE READ' as const;

/** One transaction; commits only with `apply: true`. Any failure rolls everything back. */
export async function runCleanup(
  manager: EntityManager,
  opts: CleanupOptions,
): Promise<CleanupReport> {
  try {
    return await manager.transaction(CLEANUP_ISOLATION, async (tx) => {
      const report = await cleanupInTransaction(tx, opts);
      if (!opts.apply) throw new DryRunRollback(report);
      return report;
    });
  } catch (err) {
    if (err instanceof DryRunRollback) return err.report;
    throw err;
  }
}
