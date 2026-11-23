/**
 * SIA-10 — least-privilege database runtime role.
 *
 * The API and worker are meant to connect as a role that can read and write rows but
 * cannot change the schema (`ziyarati_runtime`, see `infra/runbooks/db-runtime-role.md`).
 * Only the deploy's migrate task connects as the schema owner. Several start-up
 * bootstraps still issue `CREATE ... IF NOT EXISTS` / `ALTER TABLE ... IF NOT EXISTS`
 * so a `synchronize=true` dev box gets the objects migrations would create. PostgreSQL
 * refuses that DDL to a non-owner EVEN WHEN THE OBJECT ALREADY EXISTS, so under the
 * runtime role every bootstrap statement would fail and degrade readiness.
 *
 * This module decides, once per DataSource, which mode the process runs in:
 *
 *  - `owner`   — the connected role owns the schema (dev, tests, today's production):
 *                bootstraps run their DDL exactly as before.
 *  - `runtime` — the connected role does not own the schema: bootstraps issue NO DDL.
 *                Each statement is mapped to a read-only catalog probe instead, so a
 *                missing guard is still reported (and degrades readiness) the same way
 *                a failed CREATE was. Creating it is the migrate task's job.
 *
 * Nothing here can grant a privilege or change an object: every query is a SELECT
 * against pg_catalog.
 */

export type SchemaDdlMode = 'owner' | 'runtime';

interface Queryable {
  query(sql: string, params?: unknown[]): Promise<unknown>;
}

const modeCache = new WeakMap<object, Promise<SchemaDdlMode>>();

/**
 * `owner` when the connected role is (a member of) the owner of the current schema —
 * which, in this database, is also the owner of every table. Superusers count as
 * owners. A failed probe keeps the legacy behaviour (`owner`): the bootstrap's own
 * statements then fail and are reported exactly as they always were.
 */
export function resolveSchemaDdlMode(db: Queryable): Promise<SchemaDdlMode> {
  let pending = modeCache.get(db);
  if (!pending) {
    pending = (async (): Promise<SchemaDdlMode> => {
      try {
        const rows = (await db.query(
          `SELECT pg_has_role(current_user, n.nspowner, 'USAGE') AS owns
             FROM pg_namespace n
            WHERE n.nspname = current_schema()`,
        )) as Array<{ owns: boolean }>;
        if (rows.length === 0) return 'owner';
        return rows[0].owns === false ? 'runtime' : 'owner';
      } catch {
        return 'owner';
      }
    })();
    modeCache.set(db, pending);
  }
  return pending;
}

/** A read-only catalog query answering "is the object this DDL would create present?". */
export interface CatalogProbe {
  /** Human description of what is checked, e.g. `index uq_refund_idem on refunds`. */
  object: string;
  /** Returns exactly one row with a boolean column `ok`. */
  sql: string;
  params: unknown[];
}

// An identifier: bare (folded to lower case, as PostgreSQL does) or double-quoted.
const IDENT = String.raw`("[^"]+"|[A-Za-z_][A-Za-z0-9_$]*)`;

function ident(token: string): string {
  return token.startsWith('"') ? token.slice(1, -1) : token.toLowerCase();
}

const INDEX_RE = new RegExp(
  String.raw`^CREATE\s+(?:UNIQUE\s+)?INDEX\s+(?:CONCURRENTLY\s+)?IF\s+NOT\s+EXISTS\s+${IDENT}\s+ON\s+(?:ONLY\s+)?${IDENT}`,
  'i',
);
const TABLE_RE = new RegExp(
  String.raw`^CREATE\s+TABLE\s+IF\s+NOT\s+EXISTS\s+${IDENT}`,
  'i',
);
const ALTER_TABLE_RE = new RegExp(
  String.raw`^ALTER\s+TABLE\s+(?:IF\s+EXISTS\s+)?${IDENT}\s+(.*)$`,
  'is',
);
const ADD_COLUMN_RE = new RegExp(
  String.raw`ADD\s+COLUMN\s+IF\s+NOT\s+EXISTS\s+${IDENT}`,
  'gi',
);
const DROP_NOT_NULL_RE = new RegExp(
  String.raw`^ALTER\s+COLUMN\s+${IDENT}\s+DROP\s+NOT\s+NULL$`,
  'i',
);
const EXTENSION_RE = new RegExp(
  String.raw`^CREATE\s+EXTENSION\s+IF\s+NOT\s+EXISTS\s+${IDENT}$`,
  'i',
);
const FUNCTION_RE = new RegExp(
  String.raw`^CREATE\s+OR\s+REPLACE\s+FUNCTION\s+${IDENT}\s*\(`,
  'i',
);
const TRIGGER_RE = new RegExp(
  String.raw`CREATE\s+TRIGGER\s+${IDENT}\s+(?:BEFORE|AFTER|INSTEAD\s+OF)\s+[\s\S]*?\bON\s+${IDENT}`,
  'i',
);

/**
 * Maps one bootstrap DDL statement to the catalog probe that proves its object is
 * present. Returns `null` for a statement shape it does not recognise — the caller
 * treats that as "cannot be verified", never as "present".
 */
export function ddlCatalogProbe(sql: string): CatalogProbe | null {
  const stmt = sql.replace(/\s+/g, ' ').trim().replace(/;$/, '').trim();

  let m = INDEX_RE.exec(stmt);
  if (m) {
    const [index, table] = [ident(m[1]), ident(m[2])];
    return {
      object: `index ${index} on ${table}`,
      sql: `SELECT EXISTS (
              SELECT 1 FROM pg_index x
                JOIN pg_class i ON i.oid = x.indexrelid
                JOIN pg_class t ON t.oid = x.indrelid
                JOIN pg_namespace n ON n.oid = i.relnamespace
               WHERE n.nspname = current_schema() AND i.relname = $1 AND t.relname = $2
                 AND x.indisvalid) AS ok`,
      params: [index, table],
    };
  }

  m = TABLE_RE.exec(stmt);
  if (m) {
    const table = ident(m[1]);
    return {
      object: `table ${table}`,
      sql: `SELECT EXISTS (
              SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
               WHERE n.nspname = current_schema() AND c.relname = $1
                 AND c.relkind IN ('r', 'p')) AS ok`,
      params: [table],
    };
  }

  m = ALTER_TABLE_RE.exec(stmt);
  if (m) {
    const table = ident(m[1]);
    const rest = m[2].trim();
    const columns = [...rest.matchAll(ADD_COLUMN_RE)].map((c) => ident(c[1]));
    // Every clause must be an ADD COLUMN IF NOT EXISTS for the column probe to be exact.
    const clauses = rest.split(/,(?![^(]*\))/).length;
    if (columns.length > 0 && columns.length === clauses) {
      return {
        object: `column(s) ${columns.join(', ')} on ${table}`,
        sql: `SELECT count(*) = $3::int AS ok
                FROM pg_attribute a
                JOIN pg_class c ON c.oid = a.attrelid
                JOIN pg_namespace n ON n.oid = c.relnamespace
               WHERE n.nspname = current_schema() AND c.relname = $1
                 AND a.attname = ANY($2::text[]) AND a.attnum > 0 AND NOT a.attisdropped`,
        params: [table, columns, columns.length],
      };
    }
    const nn = DROP_NOT_NULL_RE.exec(rest);
    if (nn) {
      const column = ident(nn[1]);
      return {
        object: `nullable column ${table}.${column}`,
        sql: `SELECT EXISTS (
                SELECT 1 FROM pg_attribute a
                  JOIN pg_class c ON c.oid = a.attrelid
                  JOIN pg_namespace n ON n.oid = c.relnamespace
                 WHERE n.nspname = current_schema() AND c.relname = $1 AND a.attname = $2
                   AND a.attnum > 0 AND NOT a.attisdropped AND NOT a.attnotnull) AS ok`,
        params: [table, column],
      };
    }
    return null;
  }

  m = EXTENSION_RE.exec(stmt);
  if (m) {
    const ext = ident(m[1]);
    return {
      object: `extension ${ext}`,
      sql: `SELECT EXISTS (SELECT 1 FROM pg_extension WHERE extname = $1) AS ok`,
      params: [ext],
    };
  }

  m = FUNCTION_RE.exec(stmt);
  if (m) {
    const fn = ident(m[1]);
    return {
      object: `function ${fn}()`,
      sql: `SELECT EXISTS (
              SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
               WHERE n.nspname = current_schema() AND p.proname = $1) AS ok`,
      params: [fn],
    };
  }

  if (/^DO\b/i.test(stmt)) {
    m = TRIGGER_RE.exec(stmt);
    if (m) {
      const [trigger, table] = [ident(m[1]), ident(m[2])];
      // `tgenabled <> 'D'`: a trigger that exists but is DISABLED enforces nothing.
      return {
        object: `enabled trigger ${trigger} on ${table}`,
        sql: `SELECT EXISTS (
                SELECT 1 FROM pg_trigger g
                  JOIN pg_class c ON c.oid = g.tgrelid
                  JOIN pg_namespace n ON n.oid = c.relnamespace
                 WHERE n.nspname = current_schema() AND c.relname = $2 AND g.tgname = $1
                   AND NOT g.tgisinternal AND g.tgenabled <> 'D') AS ok`,
        params: [trigger, table],
      };
    }
  }

  return null;
}

export type DdlPresence =
  | { status: 'present'; object: string }
  | { status: 'missing'; object: string }
  | { status: 'unverifiable'; object?: string; detail: string };

/** Runs the probe for one bootstrap statement. Read-only; never throws. */
export async function verifyDdlPresent(
  db: Queryable,
  sql: string,
): Promise<DdlPresence> {
  const probe = ddlCatalogProbe(sql);
  if (!probe) {
    return {
      status: 'unverifiable',
      detail: 'statement shape has no catalog probe',
    };
  }
  try {
    const rows = (await db.query(probe.sql, probe.params)) as Array<{
      ok: boolean;
    }>;
    return rows[0]?.ok === true
      ? { status: 'present', object: probe.object }
      : { status: 'missing', object: probe.object };
  } catch (err) {
    return {
      status: 'unverifiable',
      object: probe.object,
      detail: (err as Error).message,
    };
  }
}

/**
 * Runs `statements` as DDL when the connected role owns the schema; otherwise runs
 * none of them and checks the catalog for each object instead. Throws when any
 * statement fails (owner) or any object is absent or unverifiable (runtime), so the
 * caller's existing fail-soft `catch` keeps working unchanged in both modes.
 */
export async function ensureOrVerifyDdl(
  db: Queryable,
  statements: readonly string[],
): Promise<SchemaDdlMode> {
  const mode = await resolveSchemaDdlMode(db);
  if (mode === 'owner') {
    for (const sql of statements) await db.query(sql);
    return mode;
  }
  const absent: string[] = [];
  for (const sql of statements) {
    const presence = await verifyDdlPresent(db, sql);
    if (presence.status !== 'present') {
      absent.push(presence.object ?? sql.replace(/\s+/g, ' ').trim());
    }
  }
  if (absent.length > 0) {
    throw new Error(
      `not provisioned by the migrations: ${absent.join('; ')} ` +
        '(the runtime database role does not run start-up DDL; run the migrate task)',
    );
  }
  return mode;
}

/**
 * Refuses, before anything changes, when the connected role cannot switch the
 * append-only guard triggers on `tables` (only the table owner can run
 * `ALTER TABLE ... DISABLE TRIGGER`). Used by the operator-only whole-clinic removal
 * paths, which must run with the schema-owner (migration) credentials, never the
 * runtime role.
 */
export async function assertCanSwitchGuardTriggers(
  db: Queryable,
  tables: readonly string[],
): Promise<void> {
  if (tables.length === 0) return;
  const rows = (await db.query(
    `SELECT c.relname AS name
       FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = current_schema() AND c.relname = ANY($1::text[])
        AND NOT pg_has_role(current_user, c.relowner, 'USAGE')`,
    [[...new Set(tables)]],
  )) as Array<{ name: string }>;
  if (rows.length > 0) {
    throw new Error(
      `The connected database role does not own ${rows
        .map((r) => `"${r.name}"`)
        .join(', ')}, so it cannot switch the append-only guard triggers. ` +
        'Run this operator command with the schema-owner (migration) database URL, never the runtime role. Nothing was changed.',
    );
  }
}
