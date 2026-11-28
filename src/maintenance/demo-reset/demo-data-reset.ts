/**
 * ONE-TIME full reset of DEMO data before real data is loaded — `npm run demo-data:reset`.
 *
 * Not a migration on purpose: a migration runs by itself on every deploy, and "delete every clinic"
 * must never be something a deploy does. It is run by hand, is a dry run unless `--apply`, and
 * does ALL database work in ONE transaction (a dry run executes every delete, then rolls back, so
 * the printed counts are exact).
 *
 * WHAT IS DELETED is computed from the DATABASE catalog, never from a hand-kept list of tables
 * (see `tenant-offboarding.plan.ts`): every table owned by a clinic directly (a tenant column) or
 * through a foreign key, children first, each table deleted explicitly — no TRUNCATE, no reliance
 * on CASCADE. On top of the clinics themselves it removes the plan catalogue and plan feature
 * assignments, and (opt-in) marketplace patient accounts.
 *
 * WHAT IS KEPT: platform users (no clinic) and anyone holding the super_admin role, system roles
 * and permissions, system settings, lookups, encryption keys, the migrations table, accountability
 * records (`deletion_evidence`, `data_subject_requests`, `demo_reset_runs`) and everything the
 * schema marks as shared or not clinic-owned.
 *
 * WHAT IS HELD (never assumed demo): a clinic with a record that references a payment gateway and
 * is not proven test data (see money.ts), that still contains a protected user, or that holds ANY NPHIES
 * insurance record (spec 020, R-15: retain, no purge — it is never releasable). Held clinics
 * keep ALL their rows and the plans they reference; the report says why. The operator releases a
 * clinic by id after checking the gateway dashboard.
 *
 * FAIL CLOSED, inside the transaction (any failure rolls everything back):
 *   - every table's retained rows (those NOT selected) must be unchanged — "nothing outside the
 *     scope was deleted" is checked for all tables, not asserted;
 *   - protected users must still exist; no selected clinic may remain;
 *   - no row may point at a deleted clinic or one of the known soft references (no FK to enforce);
 *   - a retained row that references a deleted row is detached (nullable FK, counted and reported)
 *     or blocks the run (NOT NULL FK).
 * Stored files are purged only AFTER the commit and failures are reported per clinic prefix.
 */
import { randomUUID } from 'node:crypto';
import type { DataSource, EntityManager } from 'typeorm';

import {
  NPHIES_TABLES,
  withFinanceGuardsOff,
} from '../../modules/data-governance/finance-immutable-tables';
import { loadPlannerSchema } from '../../modules/data-governance/tenant-offboarding.catalog';
import {
  GLOBAL_TABLES,
  NOT_REACHED,
  RETAINED_PROOF_TABLES,
  buildTenantDeletionPlan,
  type PlannerEntity,
  type TenantDeletionStep,
} from '../../modules/data-governance/tenant-offboarding.plan';
import type { Db } from '../trial-plan-cleanup';
import type { BackupFn, BackupResult } from './backup';
import { collectMoneyEvidence, type MoneyEvidence } from './money';
import type { ResetStorage } from './storage';

export const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const LEDGER_TABLE = 'transactions';
export const LEDGER_TRIGGER = 'transactions_no_mutate';
export const EVIDENCE_TABLE = 'demo_reset_runs';
const SUPER_ADMIN_SLUG = 'super_admin';
const PLANS = 'subscription_plans';
const FEATURE_PLANS = 'feature_plans';
const MARKETPLACE_PATIENTS = 'patients';

/** References with no foreign key, so the database cannot guard them. */
const SOFT_REFERENCES: ReadonlyArray<{
  child: string;
  col: string;
  parent: string;
}> = [
  {
    child: 'subscription_invoices',
    col: 'subscription_id',
    parent: 'subscriptions',
  },
  { child: 'subscription_invoices', col: 'target_plan_id', parent: PLANS },
  {
    child: 'subscription_usage',
    col: 'subscription_id',
    parent: 'subscriptions',
  },
  { child: FEATURE_PLANS, col: 'plan_id', parent: PLANS },
  {
    child: 'tenant_payment_methods',
    col: 'source_invoice_id',
    parent: 'subscription_invoices',
  },
];

export type HoldCode =
  | 'UNVERIFIED_GATEWAY_RECORD'
  | 'PROTECTED_USER_IN_CLINIC'
  | 'NPHIES_REGULATORY_HOLD';

export interface HeldClinic {
  tenantId: string;
  name: string | null;
  reasons: Array<{
    code: HoldCode;
    count: number;
    sample: Array<Record<string, string | null>>;
  }>;
}

export interface TableRow {
  table: string;
  before: number;
  deleted: number;
  after: number;
}

export interface StorageOutcome {
  tenantId: string;
  objectsFound: number;
  bytes: number;
  versionsRemoved: number;
  status: 'purged' | 'nothing_to_purge' | 'failed' | 'dry_run';
  error?: string;
}

export interface ResetReport {
  mode: 'discover' | 'dry-run' | 'apply';
  database: string;
  startedAt: string;
  finishedAt?: string;
  selection: {
    clinicsFound: number;
    clinicsSelected: number;
    clinicsHeld: number;
    clinicsKept: number;
    selectedIds: string[];
    held: HeldClinic[];
    released: string[];
    kept: string[];
    unknownIds: string[];
  };
  protectedUsers: Array<{ id: string; email: string | null; why: string }>;
  headline: Record<string, number>;
  tables: TableRow[];
  untouchedEmptyTables: number;
  plans: {
    deleted: number;
    featureAssignmentsDeleted: number;
    kept: Array<{ id: string; name: string; reason: string }>;
  };
  detachedReferences: Array<{ table: string; column: string; rows: number }>;
  retained: Array<{ table: string; rows: number; reason: string }>;
  excluded: Array<{ what: string; count: number; reason: string }>;
  checks: {
    retainedRowsUnchanged: boolean;
    protectedUsersPresent: boolean;
    noSelectedClinicLeft: boolean;
    orphans: Array<{ where: string; before: number; after: number }>;
    ledgerGuardRestored: boolean;
  };
  storage: {
    configured: boolean;
    label?: string;
    skipped?: string;
    filesFound: number;
    bytesFound: number;
    filesPurged: number;
    failed: number;
    outcomes: StorageOutcome[];
    unknownPrefixes: string[];
  };
  clinics?: Array<Record<string, string | number | boolean | null>>;
  planCatalogue?: Array<Record<string, string | number | boolean | null>>;
  backup?: BackupResult | { kind: 'none'; note: string };
  evidenceId?: string;
  status?: 'COMPLETED' | 'PARTIAL' | 'FAILED' | 'DRY_RUN' | 'DISCOVER';
}

export interface ResetOptions {
  mode: ResetReport['mode'];
  /** The database name the operator is connected to (checked by the CLI before apply). */
  database: string;
  keepTenantIds?: string[];
  releaseHeldTenantIds?: string[];
  includeMarketplacePatients?: boolean;
  storage?: ResetStorage | null;
  /** Apply with no storage configured is refused unless the operator said so. */
  skipStorage?: boolean;
  backup?: BackupFn | null;
  backupAttested?: string;
  operator?: string;
  /** TEST SEAM: called after each delete step inside the transaction. */
  onStep?: (table: string) => void | Promise<void>;
}

export class ResetRefusal extends Error {}
class DryRunRollback extends Error {
  constructor(readonly payload: unknown) {
    super('dry run');
  }
}

const q = (ident: string) => `"${ident.replace(/"/g, '""')}"`;
const maskEmail = (e: string | null) =>
  e ? e.replace(/^(.).*(@.*)$/, '$1***$2') : null;

/** `"col" = :tenant` -> `"col"::text = ANY($1::text[])` — text on both sides: some columns are varchar. */
export function bindPredicate(predicate: string): string {
  const out = predicate.replace(
    /"([^"]+)" = :tenant\b/g,
    (_m, col: string) => `${q(col)}::text = ANY($1::text[])`,
  );
  if (out.includes(':tenant'))
    throw new ResetRefusal(`unbindable predicate: ${predicate}`);
  return out;
}

async function count(db: Db, sql: string, params: unknown[] = []) {
  const rows = await db.query(sql, params);
  return Number(rows[0]?.n ?? 0);
}

/** Runs `DELETE|UPDATE ... ` and returns the number of rows it affected. */
async function change(db: Db, sql: string, params: unknown[] = []) {
  return count(
    db,
    `WITH d AS (${sql} RETURNING 1) SELECT count(*)::int AS n FROM d`,
    params,
  );
}

function sanityCheckPlan(plan: TenantDeletionStep[]) {
  const tables = new Set(plan.map((s) => s.table));
  for (const t of [
    'tenants',
    'users',
    'customers',
    'appointments',
    'subscriptions',
  ]) {
    if (!tables.has(t))
      throw new ResetRefusal(
        `The deletion plan does not contain "${t}": the schema is not what this tool was written against.`,
      );
  }
  if (plan[plan.length - 1].table !== 'tenants')
    throw new ResetRefusal('The deletion plan must end with tenants.');
}

interface Selection {
  all: Array<{ id: string; name: string | null }>;
  selected: string[];
  held: HeldClinic[];
  kept: string[];
  released: string[];
  unknown: string[];
  protectedUsers: ResetReport['protectedUsers'];
  evidence: MoneyEvidence[];
}

async function selectClinics(db: Db, opts: ResetOptions): Promise<Selection> {
  const all: Array<{ id: string; name: string | null }> = (
    await db.query(
      `SELECT id::text AS id, name FROM tenants ORDER BY created_at`,
    )
  ).map((r: { id: string; name: string | null }) => ({
    id: r.id,
    name: r.name,
  }));
  const known = new Set(all.map((t) => t.id));
  const keepIds = (opts.keepTenantIds ?? []).map((s) => s.toLowerCase());
  const releaseIds = (opts.releaseHeldTenantIds ?? []).map((s) =>
    s.toLowerCase(),
  );
  const unknown = [...keepIds, ...releaseIds].filter((id) => !known.has(id));
  if (unknown.length)
    throw new ResetRefusal(
      `These clinic ids are not in the database (typo?): ${unknown.join(', ')}`,
    );

  const protectedUsers: ResetReport['protectedUsers'] = (
    await db.query(
      `SELECT u.id::text AS id, u.email, u."tenantId"::text AS tenant_id,
              EXISTS (SELECT 1 FROM user_roles ur JOIN roles r ON r.id = ur."roleId"
                       WHERE ur."userId" = u.id AND r.slug = $1) AS is_super
         FROM users u
        WHERE u."tenantId" IS NULL
           OR EXISTS (SELECT 1 FROM user_roles ur JOIN roles r ON r.id = ur."roleId"
                       WHERE ur."userId" = u.id AND r.slug = $1)`,
      [SUPER_ADMIN_SLUG],
    )
  ).map(
    (r: {
      id: string;
      email: string | null;
      tenant_id: string | null;
      is_super: boolean;
    }) => ({
      id: r.id,
      email: maskEmail(r.email),
      why: r.is_super
        ? 'holds the super_admin role'
        : 'platform account (no clinic)',
      tenantId: r.tenant_id,
    }),
  );

  const candidates = all.map((t) => t.id).filter((id) => !keepIds.includes(id));
  const held = new Map<string, HeldClinic>();
  const hold = (
    tenantId: string,
    code: HoldCode,
    count: number,
    sample: Array<Record<string, string | null>>,
  ) => {
    const h = held.get(tenantId) ?? {
      tenantId,
      name: all.find((t) => t.id === tenantId)?.name ?? null,
      reasons: [],
    };
    h.reasons.push({ code, count, sample: sample.slice(0, 5) });
    held.set(tenantId, h);
  };

  // 1. A protected user inside a clinic: the user is never deleted, and a clinic cannot be deleted while it has one.
  const inClinic = (
    protectedUsers as Array<{
      id: string;
      why: string;
      tenantId?: string | null;
    }>
  ).filter((u) => u.tenantId && candidates.includes(u.tenantId));
  const byClinic = new Map<string, typeof inClinic>();
  for (const u of inClinic)
    byClinic.set(u.tenantId!, [...(byClinic.get(u.tenantId!) ?? []), u]);
  for (const [tid, us] of byClinic)
    hold(
      tid,
      'PROTECTED_USER_IN_CLINIC',
      us.length,
      us.map((u) => ({ userId: u.id, why: u.why })),
    );

  // 2. Gateway records that are not proven test data.
  const evidence = await collectMoneyEvidence(db, candidates);
  const unverified = evidence.filter((e) => !e.verifiedTest);
  const byTenant = new Map<string, MoneyEvidence[]>();
  for (const e of unverified)
    byTenant.set(e.tenantId, [...(byTenant.get(e.tenantId) ?? []), e]);
  for (const [tid, es] of byTenant)
    hold(
      tid,
      'UNVERIFIED_GATEWAY_RECORD',
      es.length,
      es.map((e) => ({
        source: e.source,
        id: e.id,
        provider: e.provider,
        status: e.status,
        reference: e.reference,
      })),
    );

  // 3. NPHIES insurance records (spec 020, R-15, OQ-LEG-02): submitted transactions and their exact bytes are
  //    retained, so a clinic that has any is held, and no option releases it (no approved purge policy exists).
  if (candidates.length > 0) {
    const platformRegistry = new Set([
      'nphies_payers',
      'nphies_code_systems',
      'nphies_codes',
    ]);
    const nphiesByClinic = new Map<
      string,
      Array<Record<string, string | null>>
    >();
    for (const table of NPHIES_TABLES.filter((t) => !platformRegistry.has(t))) {
      const exists: Array<{ ok: boolean }> = await db.query(
        `SELECT to_regclass($1) IS NOT NULL AS ok`,
        [`public."${table}"`],
      );
      if (!exists[0]?.ok) continue;
      const rows: Array<{ tenant_id: string; n: number }> = await db.query(
        `SELECT "tenantId"::text AS tenant_id, count(*)::int AS n FROM "${table}" WHERE "tenantId" = ANY($1::uuid[]) GROUP BY 1`,
        [candidates],
      );
      for (const r of rows)
        nphiesByClinic.set(r.tenant_id, [
          ...(nphiesByClinic.get(r.tenant_id) ?? []),
          { table, rows: String(r.n) },
        ]);
    }
    for (const [tid, ts] of nphiesByClinic)
      hold(
        tid,
        'NPHIES_REGULATORY_HOLD',
        ts.reduce((n, t) => n + Number(t.rows), 0),
        ts,
      );
  }

  // Released clinics lose only the gateway hold — a protected user or an NPHIES hold can never be released.
  const released: string[] = [];
  for (const id of releaseIds) {
    const h = held.get(id);
    if (!h) continue;
    const hadGateway = h.reasons.some(
      (r) => r.code === 'UNVERIFIED_GATEWAY_RECORD',
    );
    h.reasons = h.reasons.filter((r) => r.code !== 'UNVERIFIED_GATEWAY_RECORD');
    if (hadGateway) released.push(id);
    if (h.reasons.length === 0) held.delete(id);
  }

  const heldIds = new Set(held.keys());
  return {
    all,
    selected: candidates.filter((id) => !heldIds.has(id)),
    held: [...held.values()],
    kept: keepIds,
    released,
    unknown,
    protectedUsers: protectedUsers.map(({ id, email, why }) => ({
      id,
      email,
      why,
    })),
    evidence,
  };
}

function lookupTables(schema: PlannerEntity[]) {
  return new Map(schema.map((e) => [e.tableName, e]));
}

/** Retained rows that reference a row about to be deleted: detach (nullable) or block (NOT NULL). */
async function detachReferences(
  db: Db,
  schema: PlannerEntity[],
  plan: TenantDeletionStep[],
  selected: string[],
) {
  const byTable = lookupTables(schema);
  const step = new Map(plan.map((s) => [s.table, s]));
  const detached: ResetReport['detachedReferences'] = [];
  const blocked: string[] = [];
  for (const child of schema) {
    for (const fk of child.foreignKeys) {
      const parent = fk.referencedEntityMetadata.tableName;
      const parentStep = step.get(parent);
      if (!parentStep || fk.columnNames.length !== 1) continue;
      const col = fk.columnNames[0];
      const pk = fk.referencedColumnNames[0];
      const childStep = step.get(child.tableName);
      // Skip the edge the planner itself used for ownership: its rows are exactly the selected ones.
      if (childStep) {
        const expected =
          parent === 'tenants'
            ? `${q(col)} = :tenant`
            : `${q(col)} IN (SELECT ${q(pk)} FROM ${q(parent)} WHERE ${parentStep.predicate})`;
        if (childStep.predicate === expected) continue;
      }
      const pointsAtDeleted = `${q(col)} IN (SELECT ${q(pk)} FROM ${q(parent)} WHERE ${bindPredicate(parentStep.predicate)})`;
      const notDeleted = childStep
        ? ` AND NOT COALESCE((${bindPredicate(childStep.predicate)}), false)`
        : '';
      const n = await count(
        db,
        `SELECT count(*)::int AS n FROM ${q(child.tableName)} WHERE ${pointsAtDeleted}${notDeleted}`,
        [selected],
      );
      if (n === 0) continue;
      const nullable = byTable
        .get(child.tableName)
        ?.columns.find((c) => c.databaseName === col)?.isNullable;
      if (!nullable) {
        blocked.push(`${child.tableName}.${col} (${n} rows)`);
        continue;
      }
      const rows = await change(
        db,
        `UPDATE ${q(child.tableName)} SET ${q(col)} = NULL WHERE ${pointsAtDeleted}${notDeleted}`,
        [selected],
      );
      detached.push({ table: child.tableName, column: col, rows });
    }
  }
  if (blocked.length)
    throw new ResetRefusal(
      `Rows that stay reference rows that would be deleted through a NOT NULL foreign key: ${blocked.join('; ')}. Nothing was deleted.`,
    );
  return detached;
}

async function orphanCounts(db: Db, schema: PlannerEntity[]) {
  const out = new Map<string, number>();
  for (const e of schema) {
    if (
      RETAINED_PROOF_TABLES.has(e.tableName) ||
      e.tableName === EVIDENCE_TABLE
    )
      continue;
    for (const c of e.columns) {
      if (c.databaseName !== 'tenant_id' && c.databaseName !== 'tenantId')
        continue;
      const n = await count(
        db,
        `SELECT count(*)::int AS n FROM ${q(e.tableName)} t
          WHERE t.${q(c.databaseName)} IS NOT NULL
            AND NOT EXISTS (SELECT 1 FROM tenants x WHERE x.id::text = t.${q(c.databaseName)}::text)`,
      );
      out.set(`${e.tableName}.${c.databaseName} -> tenants`, n);
    }
  }
  const tables = new Set(schema.map((e) => e.tableName));
  for (const r of SOFT_REFERENCES) {
    if (!tables.has(r.child) || !tables.has(r.parent)) continue;
    const n = await count(
      db,
      `SELECT count(*)::int AS n FROM ${q(r.child)} c
        WHERE c.${q(r.col)} IS NOT NULL
          AND NOT EXISTS (SELECT 1 FROM ${q(r.parent)} p WHERE p.id::text = c.${q(r.col)}::text)`,
    );
    out.set(`${r.child}.${r.col} -> ${r.parent}`, n);
  }
  return out;
}

interface DbOutcome {
  report: Omit<
    ResetReport,
    | 'storage'
    | 'startedAt'
    | 'finishedAt'
    | 'backup'
    | 'evidenceId'
    | 'status'
    | 'mode'
    | 'database'
  >;
  selectedIds: string[];
  knownTenantIds: string[];
}

async function inTransaction(
  m: EntityManager,
  opts: ResetOptions,
): Promise<DbOutcome> {
  const db: Db = m;
  const lock: Array<{ ok: boolean }> = await db.query(
    `SELECT pg_try_advisory_xact_lock(hashtext('ziyarati_demo_reset')) AS ok`,
  );
  if (!lock[0]?.ok)
    throw new ResetRefusal('Another demo reset is already running.');
  await db.query(`SET LOCAL lock_timeout = '30s'`);

  const schema = await loadPlannerSchema(db);
  const plan = buildTenantDeletionPlan(schema);
  sanityCheckPlan(plan);
  const sel = await selectClinics(db, opts);
  const selected = sel.selected;
  const planTables = new Set(plan.map((s) => s.table));

  const protectedIds = sel.protectedUsers.map((u) => u.id);
  const before = new Map<string, number>();
  for (const e of schema)
    before.set(
      e.tableName,
      await count(db, `SELECT count(*)::int AS n FROM ${q(e.tableName)}`),
    );
  const retainedBefore = new Map<string, number>();
  for (const s of plan)
    retainedBefore.set(
      s.table,
      await count(
        db,
        `SELECT count(*) FILTER (WHERE NOT COALESCE((${bindPredicate(s.predicate)}), false))::int AS n FROM ${q(s.table)}`,
        [selected],
      ),
    );
  const orphansBefore = await orphanCounts(db, schema);

  const deleted = new Map<string, number>();
  let detached: ResetReport['detachedReferences'] = [];
  let ledgerGuardRestored = true;
  const plansKept: ResetReport['plans']['kept'] = [];
  let plansDeleted = 0;
  let featureDeleted = 0;

  if (selected.length > 0) {
    detached = await detachReferences(db, schema, plan, selected);

    const ledgerRows = planTables.has(LEDGER_TABLE)
      ? await count(
          db,
          `SELECT count(*)::int AS n FROM ${q(LEDGER_TABLE)} WHERE ${bindPredicate(plan.find((s) => s.table === LEDGER_TABLE)!.predicate)}`,
          [selected],
        )
      : 0;
    if (ledgerRows > 0) {
      const trig: unknown[] = await db.query(
        `SELECT 1 FROM pg_trigger WHERE tgname = $1 AND tgrelid = $2::regclass AND NOT tgisinternal`,
        [LEDGER_TRIGGER, LEDGER_TABLE],
      );
      if (trig.length === 0)
        throw new ResetRefusal(
          `Expected ledger trigger "${LEDGER_TRIGGER}" was not found; refusing to proceed.`,
        );
      // Transactional DDL: rolled back with everything else, and re-enabled below BEFORE commit.
      await db.query(
        `ALTER TABLE ${q(LEDGER_TABLE)} DISABLE TRIGGER ${q(LEDGER_TRIGGER)}`,
      );
      ledgerGuardRestored = false;
    }

    // Finance history is append-only (spec 018 FR-083). Removing a WHOLE demo clinic is the one
    // documented exception: the guards are switched off for this transaction only (restored before
    // COMMIT, rolled back on failure), exactly like the payment ledger above.
    await withFinanceGuardsOff(db, async () => {
      for (const s of plan) {
        // Nullable foreign-key cycles (e.g. a "latest submission" pointer) are cut first.
        for (const d of s.detach ?? [])
          await change(
            db,
            `UPDATE ${q(d.table)} SET ${q(d.column)} = NULL WHERE ${bindPredicate(d.predicate)}`,
            [selected],
          );
        deleted.set(
          s.table,
          await change(
            db,
            `DELETE FROM ${q(s.table)} WHERE ${bindPredicate(s.predicate)}`,
            [selected],
          ),
        );
        await opts.onStep?.(s.table);
      }
    });
    if (!ledgerGuardRestored) {
      await db.query(
        `ALTER TABLE ${q(LEDGER_TABLE)} ENABLE TRIGGER ${q(LEDGER_TRIGGER)}`,
      );
      ledgerGuardRestored = true;
    }
  }

  // Marketplace patient accounts belong to a person, not a clinic: only with the explicit option.
  if (opts.includeMarketplacePatients && selected.length > 0) {
    deleted.set(
      MARKETPLACE_PATIENTS,
      await change(db, `DELETE FROM ${q(MARKETPLACE_PATIENTS)}`),
    );
  }

  // The plan catalogue: every plan nothing that STAYS still points at.
  {
    const stillUsed = new Map<string, string>();
    for (const e of schema)
      for (const fk of e.foreignKeys)
        if (
          fk.referencedEntityMetadata.tableName === PLANS &&
          fk.columnNames.length === 1
        ) {
          const col = fk.columnNames[0];
          const rows: Array<{ id: string; n: number }> = await db.query(
            `SELECT ${q(col)}::text AS id, count(*)::int AS n FROM ${q(e.tableName)} WHERE ${q(col)} IS NOT NULL GROUP BY 1`,
          );
          for (const r of rows)
            stillUsed.set(r.id, `${e.tableName}.${col} (${r.n})`);
        }
    const invoiceRefs: Array<{ id: string; n: number }> = await db.query(
      `SELECT target_plan_id::text AS id, count(*)::int AS n FROM subscription_invoices WHERE target_plan_id IS NOT NULL GROUP BY 1`,
    );
    for (const r of invoiceRefs)
      stillUsed.set(
        r.id,
        `${stillUsed.get(r.id) ? stillUsed.get(r.id) + '; ' : ''}subscription_invoices.target_plan_id (${r.n})`,
      );
    const keepIds = [...stillUsed.keys()];

    const kept: Array<{ id: string; name: string }> = await db.query(
      `SELECT id::text AS id, name FROM ${q(PLANS)} WHERE id::text = ANY($1::text[])`,
      [keepIds],
    );
    for (const k of kept)
      plansKept.push({
        id: k.id,
        name: k.name,
        reason: `still referenced by ${stillUsed.get(k.id)} — belongs to a clinic that was not deleted`,
      });

    plansDeleted = await change(
      db,
      `DELETE FROM ${q(PLANS)} WHERE id::text <> ALL($1::text[])`,
      [keepIds],
    );
    // Assignments of deleted plans, and any left pointing at a plan that does not exist.
    featureDeleted = await change(
      db,
      `DELETE FROM ${q(FEATURE_PLANS)} WHERE NOT EXISTS (SELECT 1 FROM ${q(PLANS)} p WHERE p.id::text = ${q(FEATURE_PLANS)}.plan_id::text)`,
    );
    deleted.set(PLANS, plansDeleted);
    deleted.set(FEATURE_PLANS, featureDeleted);
  }

  // ---------- checks (any failure throws and the whole transaction rolls back) ----------
  const after = new Map<string, number>();
  for (const e of schema)
    after.set(
      e.tableName,
      await count(db, `SELECT count(*)::int AS n FROM ${q(e.tableName)}`),
    );

  const violations: string[] = [];
  for (const s of plan)
    if (after.get(s.table) !== retainedBefore.get(s.table))
      violations.push(
        `${s.table}: ${retainedBefore.get(s.table)} rows should remain, ${after.get(s.table)} do`,
      );
  const allowedToShrink = new Set<string>([
    PLANS,
    FEATURE_PLANS,
    ...(opts.includeMarketplacePatients ? [MARKETPLACE_PATIENTS] : []),
  ]);
  for (const e of schema)
    if (
      !planTables.has(e.tableName) &&
      !allowedToShrink.has(e.tableName) &&
      after.get(e.tableName) !== before.get(e.tableName)
    )
      violations.push(
        `${e.tableName}: changed outside the reset scope (${before.get(e.tableName)} -> ${after.get(e.tableName)})`,
      );
  const protectedAfter = protectedIds.length
    ? await count(
        db,
        `SELECT count(*)::int AS n FROM users WHERE id::text = ANY($1::text[])`,
        [protectedIds],
      )
    : 0;
  if (protectedAfter !== protectedIds.length)
    violations.push('a protected user was removed');
  const leftover = selected.length
    ? await count(
        db,
        `SELECT count(*)::int AS n FROM tenants WHERE id::text = ANY($1::text[])`,
        [selected],
      )
    : 0;
  if (leftover) violations.push(`${leftover} selected clinic(s) still exist`);

  const orphansAfter = await orphanCounts(db, schema);
  const orphans = [...orphansAfter].map(([where, a]) => ({
    where,
    before: orphansBefore.get(where) ?? 0,
    after: a,
  }));
  for (const o of orphans)
    if (o.after > o.before)
      violations.push(
        `new orphan rows: ${o.where} (${o.before} -> ${o.after})`,
      );
  if (violations.length)
    throw new ResetRefusal(
      `Post-delete checks failed, everything was rolled back: ${violations.join('; ')}`,
    );

  const tables: TableRow[] = schema
    .map((e) => ({
      table: e.tableName,
      before: before.get(e.tableName) ?? 0,
      deleted: deleted.get(e.tableName) ?? 0,
      after: after.get(e.tableName) ?? 0,
    }))
    .filter((t) => t.before > 0 || t.deleted > 0)
    .sort((a, b) => b.deleted - a.deleted || a.table.localeCompare(b.table));

  const reasonFor = (table: string): string => {
    if (planTables.has(table))
      return 'platform-level rows with no clinic (system roles, platform users, platform audit)';
    if (GLOBAL_TABLES.has(table))
      return 'shared system configuration / catalogue';
    if (RETAINED_PROOF_TABLES.has(table) || table === EVIDENCE_TABLE)
      return 'accountability record; must outlive the data it describes';
    const nr = NOT_REACHED.find((n) => n.table === table);
    if (nr) return nr.reason;
    return 'not clinic-owned (technical table)';
  };
  const retained = schema
    .map((e) => ({
      table: e.tableName,
      rows: after.get(e.tableName) ?? 0,
      reason: reasonFor(e.tableName),
    }))
    .filter(
      (r) => r.rows > 0 && !(r.table === PLANS || r.table === FEATURE_PLANS),
    )
    .sort((a, b) => a.table.localeCompare(b.table));

  const excluded: ResetReport['excluded'] = [];
  if (!opts.includeMarketplacePatients)
    excluded.push({
      what: 'marketplace patient accounts (table "patients")',
      count: after.get(MARKETPLACE_PATIENTS) ?? 0,
      reason:
        'They belong to a person, not a clinic, and are not provably demo. Pass --include-marketplace-patients to delete them.',
    });
  for (const h of sel.held)
    excluded.push({
      what: `clinic ${h.tenantId}${h.name ? ` (${h.name})` : ''}`,
      count: 1,
      reason:
        h.reasons.map((r) => `${r.code} x${r.count}`).join(', ') +
        ' — all of its data is kept',
    });
  for (const id of sel.kept)
    excluded.push({
      what: `clinic ${id}`,
      count: 1,
      reason: 'kept by --keep-tenant',
    });
  for (const k of plansKept)
    excluded.push({
      what: `plan ${k.name} (${k.id})`,
      count: 1,
      reason: k.reason,
    });

  const d = (t: string) => deleted.get(t) ?? 0;
  const headline: Record<string, number> = {
    plans: d(PLANS),
    planFeatureAssignments: d(FEATURE_PLANS),
    clinics: d('tenants'),
    users: d('users'),
    branches: d('branches'),
    clinicPatients_customers: d('customers'),
    appointments: d('appointments'),
    subscriptions: d('subscriptions'),
    subscriptionInvoices: d('subscription_invoices'),
    subscriptionInvoiceLines: d('subscription_invoice_lines'),
    subscriptionUsage: d('subscription_usage'),
    patientPayments: d('payments'),
    patientRefunds: d('refunds'),
    ledgerTransactions: d('transactions'),
    reconciliationExceptions: d('payment_reconciliation_exceptions'),
    savedCards: d('tenant_payment_methods'),
    auditLogs: d('audit_logs'),
    marketplacePatients: d(MARKETPLACE_PATIENTS),
  };

  const heldReport = sel.held;
  return {
    report: {
      selection: {
        clinicsFound: sel.all.length,
        clinicsSelected: selected.length,
        clinicsHeld: heldReport.length,
        clinicsKept: sel.kept.length,
        selectedIds: selected,
        held: heldReport,
        released: sel.released,
        kept: sel.kept,
        unknownIds: sel.unknown,
      },
      protectedUsers: sel.protectedUsers,
      headline,
      tables,
      untouchedEmptyTables: schema.length - tables.length,
      plans: {
        deleted: plansDeleted,
        featureAssignmentsDeleted: featureDeleted,
        kept: plansKept,
      },
      detachedReferences: detached,
      retained,
      excluded,
      checks: {
        retainedRowsUnchanged: true,
        protectedUsersPresent: true,
        noSelectedClinicLeft: true,
        orphans,
        ledgerGuardRestored,
      },
    },
    selectedIds: selected,
    knownTenantIds: sel.all.map((t) => t.id),
  };
}

/** Read-only inventory used by `--discover`. */
async function discover(m: EntityManager, opts: ResetOptions) {
  const db: Db = m;
  const sel = await selectClinics(db, opts);
  const ids = sel.selected;
  const everyId = sel.all.map((t) => t.id); // counts for held and kept clinics too
  const per = async (table: string, col: string) =>
    new Map<string, number>(
      (
        await db.query(
          `SELECT ${q(col)}::text AS id, count(*)::int AS n FROM ${q(table)} WHERE ${q(col)}::text = ANY($1::text[]) GROUP BY 1`,
          [everyId],
        )
      ).map((r: { id: string; n: number }) => [r.id, r.n]),
    );
  const [users, customers, appts, subs] = await Promise.all([
    per('users', 'tenantId'),
    per('customers', 'tenantId'),
    per('appointments', 'tenantId'),
    per('subscriptions', 'tenantId'),
  ]);
  const clinics = sel.all.map((t) => ({
    tenantId: t.id,
    name: t.name,
    decision: ids.includes(t.id)
      ? 'DELETE'
      : sel.held.some((h) => h.tenantId === t.id)
        ? 'HELD'
        : 'KEPT',
    users: users.get(t.id) ?? 0,
    clinicPatients: customers.get(t.id) ?? 0,
    appointments: appts.get(t.id) ?? 0,
    subscriptions: subs.get(t.id) ?? 0,
  }));
  const planCatalogue: Array<Record<string, string | number | boolean | null>> =
    await db.query(
      `SELECT p.id::text AS id, p.name, p.price::text AS price, p.is_active,
            (SELECT count(*)::int FROM subscriptions s WHERE s."planId" = p.id) AS subscriptions
       FROM subscription_plans p ORDER BY p.name`,
    );
  return {
    sel,
    clinics,
    planCatalogue,
    knownTenantIds: sel.all.map((t) => t.id),
  };
}

async function storageLeg(
  storage: ResetStorage | null | undefined,
  opts: ResetOptions,
  ids: string[],
  known: string[],
  commit: boolean,
): Promise<ResetReport['storage']> {
  const base: ResetReport['storage'] = {
    configured: !!storage,
    label: storage?.label,
    filesFound: 0,
    bytesFound: 0,
    filesPurged: 0,
    failed: 0,
    outcomes: [],
    unknownPrefixes: [],
  };
  if (!storage)
    return {
      ...base,
      skipped: opts.skipStorage
        ? 'skipped by --skip-storage'
        : 'object storage is not configured in this environment',
    };
  for (const tenantId of ids) {
    try {
      const inv = await storage.inventory(tenantId);
      base.filesFound += inv.objects;
      base.bytesFound += inv.bytes;
      if (!commit) {
        base.outcomes.push({
          tenantId,
          objectsFound: inv.objects,
          bytes: inv.bytes,
          versionsRemoved: 0,
          status: 'dry_run',
        });
        continue;
      }
      const r = await storage.purge(tenantId);
      base.filesPurged += r.versionsRemoved;
      base.outcomes.push({
        tenantId,
        objectsFound: inv.objects,
        bytes: inv.bytes,
        versionsRemoved: r.versionsRemoved,
        status:
          inv.objects === 0 && r.versionsRemoved === 0
            ? 'nothing_to_purge'
            : 'purged',
      });
    } catch (err) {
      base.failed += 1;
      base.outcomes.push({
        tenantId,
        objectsFound: 0,
        bytes: 0,
        versionsRemoved: 0,
        status: 'failed',
        error: (err as Error)?.name || 'Error',
      });
    }
  }
  try {
    const knownSet = new Set(known);
    base.unknownPrefixes = (await storage.topLevelPrefixes())
      .filter((p) => !knownSet.has(p.toLowerCase()))
      .slice(0, 50);
  } catch {
    /* listing is informational */
  }
  return base;
}

async function ensureEvidenceTable(ds: DataSource) {
  await ds.query(
    `CREATE TABLE IF NOT EXISTS ${q(EVIDENCE_TABLE)} (
       id uuid PRIMARY KEY, status varchar(20) NOT NULL, database_name varchar(128) NOT NULL,
       operator varchar(128), started_at timestamptz NOT NULL DEFAULT now(), completed_at timestamptz,
       backup jsonb, report jsonb, storage_pending jsonb NOT NULL DEFAULT '[]'::jsonb)`,
  );
}

/** Counts and ids only: no clinic names, no emails. */
function sanitised(r: ResetReport): unknown {
  return JSON.parse(
    JSON.stringify(r, (k, v) =>
      k === 'name' || k === 'email' ? undefined : v,
    ),
  );
}

export async function runDemoDataReset(
  ds: DataSource,
  opts: ResetOptions,
): Promise<ResetReport> {
  const startedAt = new Date().toISOString();
  const apply = opts.mode === 'apply';

  if (opts.mode === 'discover') {
    const d = await ds.transaction('REPEATABLE READ', (m) => discover(m, opts));
    const storage = await storageLeg(
      opts.storage,
      opts,
      d.sel.selected,
      d.knownTenantIds,
      false,
    );
    return {
      mode: 'discover',
      database: opts.database,
      startedAt,
      finishedAt: new Date().toISOString(),
      status: 'DISCOVER',
      selection: {
        clinicsFound: d.sel.all.length,
        clinicsSelected: d.sel.selected.length,
        clinicsHeld: d.sel.held.length,
        clinicsKept: d.sel.kept.length,
        selectedIds: d.sel.selected,
        held: d.sel.held,
        released: d.sel.released,
        kept: d.sel.kept,
        unknownIds: d.sel.unknown,
      },
      protectedUsers: d.sel.protectedUsers,
      headline: {},
      tables: [],
      untouchedEmptyTables: 0,
      plans: { deleted: 0, featureAssignmentsDeleted: 0, kept: [] },
      detachedReferences: [],
      retained: [],
      excluded: [],
      checks: {
        retainedRowsUnchanged: true,
        protectedUsersPresent: true,
        noSelectedClinicLeft: true,
        orphans: [],
        ledgerGuardRestored: true,
      },
      storage,
      clinics: d.clinics,
      planCatalogue: d.planCatalogue,
    };
  }

  if (apply) {
    if (!opts.backup && !opts.backupAttested)
      throw new ResetRefusal(
        'Refused: --apply needs a database backup (--backup-dir, or --backup-attested <snapshot id>).',
      );
    if (!opts.storage && !opts.skipStorage)
      throw new ResetRefusal(
        'Refused: object storage is not configured here, so files would be left behind. Configure it, or pass --skip-storage to leave files for a separate purge.',
      );
  }

  let evidenceId: string | undefined;
  let backup: ResetReport['backup'] | undefined;
  if (apply) {
    await ensureEvidenceTable(ds);
    evidenceId = randomUUID();
    await ds.query(
      `INSERT INTO ${q(EVIDENCE_TABLE)} (id, status, database_name, operator) VALUES ($1, 'STARTED', $2, $3)`,
      [evidenceId, opts.database, opts.operator ?? null],
    );
    try {
      backup = opts.backup
        ? await opts.backup()
        : ({
            kind: 'attested',
            location: opts.backupAttested!,
          } as BackupResult);
      await ds.query(
        `UPDATE ${q(EVIDENCE_TABLE)} SET backup = $2 WHERE id = $1`,
        [evidenceId, JSON.stringify(backup)],
      );
    } catch (err) {
      await ds.query(
        `UPDATE ${q(EVIDENCE_TABLE)} SET status = 'FAILED', completed_at = now(), report = $2 WHERE id = $1`,
        [
          evidenceId,
          JSON.stringify({ error: `backup failed: ${(err as Error).message}` }),
        ],
      );
      throw new ResetRefusal(
        `Backup failed, nothing was deleted: ${(err as Error).message}`,
      );
    }
  }

  let outcome: DbOutcome;
  try {
    outcome = await ds.transaction('REPEATABLE READ', async (m) => {
      const o = await inTransaction(m, opts);
      if (!apply) throw new DryRunRollback(o);
      return o;
    });
  } catch (err) {
    if (err instanceof DryRunRollback) outcome = err.payload as DbOutcome;
    else {
      if (evidenceId)
        await ds.query(
          `UPDATE ${q(EVIDENCE_TABLE)} SET status = 'FAILED', completed_at = now(), report = $2 WHERE id = $1`,
          [
            evidenceId,
            JSON.stringify({ error: (err as Error).message.slice(0, 2000) }),
          ],
        );
      throw err;
    }
  }

  const storage = await storageLeg(
    opts.storage,
    opts,
    outcome.selectedIds,
    outcome.knownTenantIds,
    apply,
  );
  const report: ResetReport = {
    mode: apply ? 'apply' : 'dry-run',
    database: opts.database,
    startedAt,
    finishedAt: new Date().toISOString(),
    ...outcome.report,
    storage,
    backup,
    evidenceId,
    status: apply ? (storage.failed > 0 ? 'PARTIAL' : 'COMPLETED') : 'DRY_RUN',
  };
  report.headline.filesInStorage = storage.filesFound;
  report.headline.filesPurged = storage.filesPurged;

  if (apply && evidenceId) {
    const pending = storage.outcomes
      .filter((o) => o.status === 'failed')
      .map((o) => o.tenantId);
    await ds.query(
      `UPDATE ${q(EVIDENCE_TABLE)} SET status = $2, completed_at = now(), report = $3, storage_pending = $4 WHERE id = $1`,
      [
        evidenceId,
        report.status,
        JSON.stringify(sanitised(report)),
        JSON.stringify(pending),
      ],
    );
  }
  return report;
}

/** Re-purges clinic prefixes the last apply could not purge (storage failed after the DB commit). */
export async function retryStoragePurge(ds: DataSource, storage: ResetStorage) {
  await ensureEvidenceTable(ds);
  const runs: Array<{ id: string; storage_pending: string[] }> = await ds.query(
    `SELECT id, storage_pending FROM ${q(EVIDENCE_TABLE)} WHERE jsonb_array_length(storage_pending) > 0 ORDER BY started_at`,
  );
  const results: Array<{
    runId: string;
    tenantId: string;
    status: 'purged' | 'failed';
  }> = [];
  for (const run of runs) {
    const still: string[] = [];
    for (const tenantId of run.storage_pending) {
      if (!UUID_RE.test(tenantId)) continue;
      try {
        await storage.purge(tenantId);
        results.push({ runId: run.id, tenantId, status: 'purged' });
      } catch {
        still.push(tenantId);
        results.push({ runId: run.id, tenantId, status: 'failed' });
      }
    }
    await ds.query(
      `UPDATE ${q(EVIDENCE_TABLE)} SET storage_pending = $2, status = CASE WHEN $3 THEN 'COMPLETED' ELSE status END WHERE id = $1`,
      [run.id, JSON.stringify(still), still.length === 0],
    );
  }
  return results;
}
