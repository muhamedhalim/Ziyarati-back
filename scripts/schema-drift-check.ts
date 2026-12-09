/**
 * D-01 — schema drift gate (database indexing audit, completion task).
 *
 * Compares what the ENTITIES describe with what the MIGRATIONS built, using
 * TypeORM's own schema builder (`createSchemaBuilder().log()`: the SQL that
 * `synchronize` / `migration:generate` WOULD run — printed, never executed).
 *
 * Every statement is classified, and the result is compared with the reviewed
 * baseline `scripts/schema-drift-baseline.json`:
 *
 *  - a statement NOT in the baseline is new, unexpected drift → exit 1;
 *  - a baseline entry that is no longer produced is stale → exit 1 (the
 *    baseline can only shrink deliberately, never rot silently);
 *  - categories marked `"gate": "fail"` fail even when baselined.
 *
 * Usage (never against Production — it refuses non-local hosts):
 *   npx ts-node -r tsconfig-paths/register scripts/schema-drift-check.ts            # DATABASE_URL = a migration-built DB
 *   npx ts-node -r tsconfig-paths/register scripts/schema-drift-check.ts --fresh    # build a throwaway DB from migrations first
 *   ... --update-baseline   # rewrite the baseline (review the diff! new entries get their category's default justification)
 *
 * The connection is read-only (`default_transaction_read_only=on`) except in
 * --fresh mode, where only the throwaway database is created, migrated and dropped.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Client } from 'pg';
import { DataSource } from 'typeorm';

const BASELINE = join(__dirname, 'schema-drift-baseline.json');
const args = new Set(process.argv.slice(2));

type Category =
  | 'NAMING_ONLY_INDEX'
  | 'NAMING_ONLY_FK'
  | 'NAMING_OR_KIND_ONLY_UNIQUE'
  | 'MIGRATION_OWNED_INDEX_NOT_IN_ENTITY'
  | 'MIGRATION_OWNED_UNIQUE_NOT_IN_ENTITY'
  | 'MIGRATION_OWNED_FK_NOT_IN_ENTITY'
  | 'MIGRATION_OWNED_CHECK_OR_EXCLUDE'
  | 'ENTITY_COLUMN_TYPE_MISMATCH'
  | 'ENTITY_NULLABILITY_MISMATCH'
  | 'ENTITY_DEFAULT_MISMATCH'
  | 'DB_COLUMN_NOT_IN_ENTITY'
  | 'ENTITY_EXPRESSION_INDEX_UNSUPPORTED'
  | 'LEGITIMATE_MISSING_MIGRATION'
  | 'UNCLASSIFIED';

/** Default justification per category; written to the baseline for every new entry. */
const CATEGORY_NOTES: Record<
  Category,
  { gate: 'baseline' | 'fail'; note: string }
> = {
  NAMING_ONLY_INDEX: {
    gate: 'baseline',
    note: 'Same table, key, uniqueness and predicate; only the name differs (migration name vs TypeORM hash name). No schema change.',
  },
  NAMING_ONLY_FK: {
    gate: 'baseline',
    note: 'Same FK columns and target; only the constraint name differs. No schema change.',
  },
  NAMING_OR_KIND_ONLY_UNIQUE: {
    gate: 'baseline',
    note: 'Uniqueness on the same columns exists, as a differently-named constraint or as a unique index. Same guarantee.',
  },
  MIGRATION_OWNED_INDEX_NOT_IN_ENTITY: {
    gate: 'baseline',
    note: 'Index created by a migration and not declared on the entity (partial/expression/ops-specific or migration-owned). Migrations are authoritative; synchronize is disabled.',
  },
  MIGRATION_OWNED_UNIQUE_NOT_IN_ENTITY: {
    gate: 'baseline',
    note: 'Unique guard created by a migration (often partial, soft-delete aware) that TypeORM metadata cannot express. Must never be dropped.',
  },
  MIGRATION_OWNED_FK_NOT_IN_ENTITY: {
    gate: 'baseline',
    note: 'FK created by a migration that the entity does not model (composite (id, tenantId) targets, raw uuid columns). Must never be dropped.',
  },
  MIGRATION_OWNED_CHECK_OR_EXCLUDE: {
    gate: 'baseline',
    note: 'CHECK/EXCLUDE constraint owned by migrations; TypeORM drops any check it does not know about. Must never be dropped.',
  },
  ENTITY_COLUMN_TYPE_MISMATCH: {
    gate: 'baseline',
    note: 'KNOWN DEFECT: entity column type differs from the migrated column (e.g. timestamp vs timestamptz, varchar length); TypeORM would DROP and re-ADD the column (data loss). Never synchronize. Reconcile in a separate, behaviour-reviewed change.',
  },
  ENTITY_NULLABILITY_MISMATCH: {
    gate: 'baseline',
    note: 'Entity relation is nullable while the migrated column is NOT NULL (database is stricter), or vice versa. Database is the authority.',
  },
  ENTITY_DEFAULT_MISMATCH: {
    gate: 'baseline',
    note: 'Column default differs between entity and migration. No index or integrity impact.',
  },
  DB_COLUMN_NOT_IN_ENTITY: {
    gate: 'baseline',
    note: 'Column exists in the migrated schema but not on the entity (legacy column kept for compatibility).',
  },
  ENTITY_EXPRESSION_INDEX_UNSUPPORTED: {
    gate: 'baseline',
    note: 'Entity declares a plain index; the migration implements it as an expression/COALESCE index TypeORM cannot express.',
  },
  LEGITIMATE_MISSING_MIGRATION: {
    gate: 'baseline',
    note: 'KNOWN DEFECT: the entity declares an object no migration creates. Tracked in specs/database-indexing-audit/19-completion-implementation-report.md.',
  },
  UNCLASSIFIED: {
    gate: 'fail',
    note: 'Not recognised by any rule: review and either fix the schema or extend the classifier.',
  },
};

interface IndexRow {
  tbl: string;
  name: string;
  uniq: boolean;
  keys: string;
  pred: string;
  expr: boolean;
}
interface FkRow {
  name: string;
  tbl: string;
  cols: string;
  rt: string;
}

function assertLocal(url: string): void {
  const host = new URL(url).hostname;
  if (!['localhost', '127.0.0.1', '::1', 'postgres'].includes(host)) {
    throw new Error(
      `schema-drift-check: refusing non-local database host "${host}" (local/CI databases only).`,
    );
  }
}

async function catalog(url: string): Promise<{
  idx: Map<string, IndexRow>;
  fks: Map<string, FkRow>;
  checks: Set<string>;
}> {
  const c = new Client({
    connectionString: url,
    options: '-c default_transaction_read_only=on',
  });
  await c.connect();
  try {
    const idxRows = (
      await c.query(`
      SELECT ct.relname AS tbl, ci.relname AS name, i.indisunique AS uniq, i.indexprs IS NOT NULL AS expr,
             COALESCE(pg_get_expr(i.indpred, i.indrelid), '') AS pred,
             (SELECT string_agg(a.attname, ',' ORDER BY k.o) FROM unnest(i.indkey) WITH ORDINALITY k(n, o)
                JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = k.n WHERE k.o <= i.indnkeyatts) AS keys
        FROM pg_index i JOIN pg_class ci ON ci.oid = i.indexrelid JOIN pg_class ct ON ct.oid = i.indrelid
        JOIN pg_namespace n ON n.oid = ct.relnamespace WHERE n.nspname = 'public'`)
    ).rows as IndexRow[];
    const fkRows = (
      await c.query(`
      SELECT con.conname AS name, cl.relname AS tbl, rc.relname AS rt,
             (SELECT string_agg(a.attname, ',' ORDER BY k.o) FROM unnest(con.conkey) WITH ORDINALITY k(n, o)
                JOIN pg_attribute a ON a.attrelid = con.conrelid AND a.attnum = k.n) AS cols
        FROM pg_constraint con JOIN pg_class cl ON cl.oid = con.conrelid JOIN pg_class rc ON rc.oid = con.confrelid
       WHERE con.contype = 'f'`)
    ).rows as FkRow[];
    const chk = (
      await c.query(
        `SELECT conname FROM pg_constraint WHERE contype IN ('c', 'x')`,
      )
    ).rows as { conname: string }[];
    return {
      idx: new Map(idxRows.map((r) => [r.name, r])),
      fks: new Map(fkRows.map((r) => [r.name, r])),
      checks: new Set(chk.map((r) => r.conname)),
    };
  } finally {
    await c.end();
  }
}

const norm = (s: string) => s.replace(/\s+/g, ' ').trim();
const cols = (s: string) => s.replace(/"/g, '').replace(/\s/g, '');

export function classify(
  stmts: string[],
  cat: Awaited<ReturnType<typeof catalog>>,
): Array<{ sql: string; category: Category }> {
  const creates = new Map<string, string>();
  const addFks = new Map<string, string>();
  const addUniques = new Map<string, string>();
  for (const s of stmts) {
    let m =
      /^CREATE (UNIQUE )?INDEX "[^"]+" ON "([^"]+)" \((.*?)\)\s*(?:WHERE .*)?$/.exec(
        s,
      );
    if (m) creates.set(`${m[2]}|${cols(m[3])}|${!!m[1]}`, s);
    m =
      /^ALTER TABLE "([^"]+)" ADD CONSTRAINT "[^"]+" FOREIGN KEY \(([^)]*)\) REFERENCES "([^"]+)"/.exec(
        s,
      );
    if (m) addFks.set(`${m[1]}|${cols(m[2])}|${m[3]}`, s);
    m = /^ALTER TABLE "([^"]+)" ADD CONSTRAINT "[^"]+" UNIQUE \(([^)]*)\)/.exec(
      s,
    );
    if (m) addUniques.set(`${m[1]}|${cols(m[2])}`, s);
  }
  // A unique index with no predicate — or one whose only predicate is
  // `<its single key> IS NOT NULL` — gives the same guarantee as a plain
  // UNIQUE constraint, because PostgreSQL treats NULLs as distinct.
  const uniqueIndexKeys = new Set(
    [...cat.idx.values()]
      .filter(
        (i) =>
          i.uniq &&
          !i.expr &&
          (!i.pred ||
            (!i.keys.includes(',') && i.pred === `(${i.keys} IS NOT NULL)`)),
      )
      .map((i) => `${i.tbl}|${i.keys}`),
  );
  const paired = new Set<string>();
  const dropCols = new Set(
    stmts
      .map((s) => /^ALTER TABLE "([^"]+)" DROP COLUMN "([^"]+)"/.exec(s))
      .filter(Boolean)
      .map((m) => `${m![1]}|${m![2]}`),
  );
  const addCols = new Set(
    stmts
      .map((s) => /^ALTER TABLE "([^"]+)" ADD "([^"]+)" /.exec(s))
      .filter(Boolean)
      .map((m) => `${m![1]}|${m![2]}`),
  );

  const first = stmts.map((s): { sql: string; category: Category | null } => {
    let m = /^DROP INDEX "public"\."([^"]+)"$/.exec(s);
    if (m) {
      const i = cat.idx.get(m[1]);
      if (!i) return { sql: s, category: 'UNCLASSIFIED' };
      const key = `${i.tbl}|${i.keys}|${i.uniq}`;
      if (creates.has(key) && !i.expr) {
        paired.add(creates.get(key)!);
        return { sql: s, category: 'NAMING_ONLY_INDEX' };
      }
      if (i.uniq && addUniques.has(`${i.tbl}|${i.keys}`) && !i.pred) {
        paired.add(addUniques.get(`${i.tbl}|${i.keys}`)!);
        return { sql: s, category: 'NAMING_OR_KIND_ONLY_UNIQUE' };
      }
      return {
        sql: s,
        category: i.uniq
          ? 'MIGRATION_OWNED_UNIQUE_NOT_IN_ENTITY'
          : 'MIGRATION_OWNED_INDEX_NOT_IN_ENTITY',
      };
    }
    m = /^ALTER TABLE "([^"]+)" DROP CONSTRAINT "([^"]+)"$/.exec(s);
    if (m) {
      const fk = cat.fks.get(m[2]);
      if (fk) {
        const key = `${fk.tbl}|${fk.cols}|${fk.rt}`;
        if (addFks.has(key)) {
          paired.add(addFks.get(key)!);
          return { sql: s, category: 'NAMING_ONLY_FK' };
        }
        return { sql: s, category: 'MIGRATION_OWNED_FK_NOT_IN_ENTITY' };
      }
      if (cat.checks.has(m[2]))
        return { sql: s, category: 'MIGRATION_OWNED_CHECK_OR_EXCLUDE' };
      const u = cat.idx.get(m[2]);
      if (u?.uniq) {
        const key = `${u.tbl}|${u.keys}`;
        if (addUniques.has(key)) {
          paired.add(addUniques.get(key)!);
          return { sql: s, category: 'NAMING_OR_KIND_ONLY_UNIQUE' };
        }
        if (creates.has(`${u.tbl}|${u.keys}|true`)) {
          paired.add(creates.get(`${u.tbl}|${u.keys}|true`)!);
          return { sql: s, category: 'NAMING_OR_KIND_ONLY_UNIQUE' };
        }
        return { sql: s, category: 'MIGRATION_OWNED_UNIQUE_NOT_IN_ENTITY' };
      }
      return { sql: s, category: 'UNCLASSIFIED' };
    }
    m = /^ALTER TABLE "([^"]+)" DROP COLUMN "([^"]+)"$/.exec(s);
    if (m)
      return {
        sql: s,
        category: addCols.has(`${m[1]}|${m[2]}`)
          ? 'ENTITY_COLUMN_TYPE_MISMATCH'
          : 'DB_COLUMN_NOT_IN_ENTITY',
      };
    m = /^ALTER TABLE "([^"]+)" ADD "([^"]+)" /.exec(s);
    if (m)
      return {
        sql: s,
        category: dropCols.has(`${m[1]}|${m[2]}`)
          ? 'ENTITY_COLUMN_TYPE_MISMATCH'
          : 'LEGITIMATE_MISSING_MIGRATION',
      };
    if (/ALTER COLUMN "[^"]+" (DROP|SET) NOT NULL$/.test(s))
      return { sql: s, category: 'ENTITY_NULLABILITY_MISMATCH' };
    if (/ALTER COLUMN "[^"]+" (SET DEFAULT .*|DROP DEFAULT)$/.test(s))
      return { sql: s, category: 'ENTITY_DEFAULT_MISMATCH' };
    return { sql: s, category: null };
  });

  return first.map(({ sql, category }) => {
    if (category) return { sql, category };
    if (paired.has(sql)) {
      if (sql.includes('FOREIGN KEY'))
        return { sql, category: 'NAMING_ONLY_FK' };
      if (sql.startsWith('CREATE'))
        return { sql, category: 'NAMING_ONLY_INDEX' };
      return { sql, category: 'NAMING_OR_KIND_ONLY_UNIQUE' };
    }
    let m =
      /^ALTER TABLE "([^"]+)" ADD CONSTRAINT "[^"]+" UNIQUE \(([^)]*)\)$/.exec(
        sql,
      );
    if (m && uniqueIndexKeys.has(`${m[1]}|${cols(m[2])}`))
      return { sql, category: 'NAMING_OR_KIND_ONLY_UNIQUE' };
    m = /^CREATE (UNIQUE )?INDEX "[^"]+" ON "([^"]+)" \((.*?)\)/.exec(sql);
    if (m) {
      const tbl = m[2];
      const key = cols(m[3]);
      const uniq = !!m[1];
      if (uniq && uniqueIndexKeys.has(`${tbl}|${key}`))
        return { sql, category: 'NAMING_OR_KIND_ONLY_UNIQUE' };
      const exprTwin = [...cat.idx.values()].some(
        (i) =>
          i.tbl === tbl &&
          i.expr &&
          i.uniq === uniq &&
          key.startsWith(
            i.keys
              .split(',')
              .filter((k) => k)
              .slice(0, 2)
              .join(','),
          ),
      );
      if (exprTwin)
        return { sql, category: 'ENTITY_EXPRESSION_INDEX_UNSUPPORTED' };
      return { sql, category: 'LEGITIMATE_MISSING_MIGRATION' };
    }
    if (/FOREIGN KEY/.test(sql))
      return { sql, category: 'LEGITIMATE_MISSING_MIGRATION' };
    return { sql, category: 'UNCLASSIFIED' };
  });
}

async function schemaLog(url: string): Promise<string[]> {
  const ds = new DataSource({
    type: 'postgres',
    url,
    entities: [
      join(__dirname, '..', 'src', 'entities', '**', '!(*.spec).{ts,js}'),
    ],
    extra: { options: '-c default_transaction_read_only=on' },
  });
  await ds.initialize();
  try {
    const log = await ds.driver.createSchemaBuilder().log();
    return log.upQueries.map((q) => norm(q.query));
  } finally {
    await ds.destroy();
  }
}

async function freshDb(
  base: string,
): Promise<{ url: string; drop: () => Promise<void> }> {
  const name = `ziyarati_drift_${process.pid}`;
  const admin = base.replace(/\/[^/?]+(\?|$)/, '/postgres$1');
  const url = base.replace(/\/[^/?]+(\?|$)/, `/${name}$1`);
  const a = new Client({ connectionString: admin });
  await a.connect();
  await a.query(`DROP DATABASE IF EXISTS ${name}`);
  await a.query(`CREATE DATABASE ${name}`);
  await a.end();
  const ds = new DataSource({
    type: 'postgres',
    url,
    migrations: [
      join(__dirname, '..', 'src', 'migrations', '!(*.spec).{ts,js}'),
    ],
    migrationsTransactionMode: 'each',
  });
  await ds.initialize();
  await ds.runMigrations();
  await ds.destroy();
  return {
    url,
    drop: async () => {
      const b = new Client({ connectionString: admin });
      await b.connect();
      await b.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
      await b.end();
    },
  };
}

interface Baseline {
  version: 1;
  categories: Record<string, { gate: string; note: string }>;
  entries: Array<{ sql: string; category: Category; note?: string }>;
}

async function main(): Promise<void> {
  const base = process.env.DATABASE_URL;
  if (!base)
    throw new Error(
      'schema-drift-check: DATABASE_URL is required (a local or CI database server).',
    );
  assertLocal(base);
  const fresh = args.has('--fresh') ? await freshDb(base) : null;
  const url = fresh?.url ?? base;
  try {
    const stmts = await schemaLog(url);
    const classified = classify(stmts, await catalog(url));
    const byCat = new Map<string, number>();
    for (const c of classified)
      byCat.set(c.category, (byCat.get(c.category) ?? 0) + 1);
    console.log(
      `schema-drift-check: ${classified.length} entity↔migration statements`,
    );
    for (const [k, v] of [...byCat].sort((x, y) => y[1] - x[1]))
      console.log(`  ${String(v).padStart(4)}  ${k}`);

    if (args.has('--update-baseline')) {
      const prev: Baseline | null = (() => {
        try {
          return JSON.parse(readFileSync(BASELINE, 'utf8'));
        } catch {
          return null;
        }
      })();
      const notes = new Map((prev?.entries ?? []).map((e) => [e.sql, e.note]));
      const out: Baseline = {
        version: 1,
        categories: CATEGORY_NOTES,
        entries: classified
          .filter((c) => CATEGORY_NOTES[c.category].gate !== 'fail')
          .map((c) => ({
            ...c,
            ...(notes.get(c.sql) ? { note: notes.get(c.sql) } : {}),
          }))
          .sort(
            (x, y) =>
              x.category.localeCompare(y.category) ||
              x.sql.localeCompare(y.sql),
          ),
      };
      writeFileSync(BASELINE, JSON.stringify(out, null, 1) + '\n');
      console.log(
        `schema-drift-check: baseline rewritten (${out.entries.length} entries). Review the git diff before committing.`,
      );
    }

    const baseline: Baseline = JSON.parse(readFileSync(BASELINE, 'utf8'));
    const known = new Map(baseline.entries.map((e) => [e.sql, e.category]));
    const now = new Set(classified.map((c) => c.sql));
    const failing = classified.filter(
      (c) => CATEGORY_NOTES[c.category].gate === 'fail',
    );
    const unexpected = classified.filter((c) => !known.has(c.sql));
    const stale = baseline.entries.filter((e) => !now.has(e.sql));
    const reclassified = classified.filter(
      (c) => known.has(c.sql) && known.get(c.sql) !== c.category,
    );
    let ok = true;
    if (failing.length) {
      ok = false;
      console.error(
        `\n✗ ${failing.length} statement(s) in a failing category:`,
      );
      failing.forEach((c) => console.error(`  [${c.category}] ${c.sql}`));
    }
    if (unexpected.length) {
      ok = false;
      console.error(
        `\n✗ ${unexpected.length} NEW drift statement(s) not in the baseline:`,
      );
      unexpected.forEach((c) => console.error(`  [${c.category}] ${c.sql}`));
    }
    if (stale.length) {
      ok = false;
      console.error(
        `\n✗ ${stale.length} baseline entr(y/ies) no longer produced — remove them (drift was fixed):`,
      );
      stale.forEach((e) => console.error(`  [${e.category}] ${e.sql}`));
    }
    if (reclassified.length) {
      ok = false;
      console.error(
        `\n✗ ${reclassified.length} statement(s) changed category:`,
      );
      reclassified.forEach((c) =>
        console.error(`  [${known.get(c.sql)} → ${c.category}] ${c.sql}`),
      );
    }
    if (!ok) {
      console.error(
        '\nFix the entity or add a migration. Only if the drift is intentional, run with --update-baseline and justify it in review.',
      );
      process.exitCode = 1;
    } else {
      console.log(
        `\n✓ schema drift matches the reviewed baseline (${baseline.entries.length} known, classified statements; 0 new, 0 stale).`,
      );
    }
  } finally {
    await fresh?.drop();
  }
}

if (require.main === module) {
  main().catch((e) => {
    console.error(`schema-drift-check: ${(e as Error).message}`);
    process.exit(1);
  });
}
