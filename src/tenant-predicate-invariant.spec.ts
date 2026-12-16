import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';

/**
 * Architecture audit SEC-01 / task 1.4 — raw SQL must filter by tenant.
 *
 * There is no database row-level security: tenant isolation rests on every
 * raw statement remembering its `"tenantId" = $n` / `tenant_id = $n`. Route
 * guards are pinned elsewhere (`test/security/*`); nothing pinned the queries.
 *
 * What this checks: every SQL template literal under `src/` (migrations and
 * entities excluded) that reads or writes a TENANT-OWNED table (an entity with
 * a tenant relation or column) must mention a tenant column, or interpolate a
 * tenant-named fragment. Statements that legitimately do not — platform-wide
 * admin reads, maintenance sweeps, the public cross-clinic directory, a
 * patient's own records across clinics, children read through an already
 * tenant-checked parent id — are listed in `tenant-predicate.baseline.json`
 * with a reason, per file and count.
 *
 * It is a RATCHET, not a proof: the baseline records what exists today, and
 * entries marked UNREVIEWED have not been audited one by one. A file may never
 * gain an unscoped statement; when one is removed, lower the count. Adding to
 * the baseline is a deliberate, reviewed edit with a real reason.
 *
 * Known limits (heuristic, by design): only template literals are scanned;
 * a SQL fragment composed at runtime from constants is judged per literal.
 */

const SRC = __dirname;
const BASELINE_FILE = join(SRC, 'tenant-predicate.baseline.json');

interface BaselineEntry {
  count: number;
  reason: string;
}

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walk(p, out);
    else if (p.endsWith('.ts') && !p.endsWith('.spec.ts')) out.push(p);
  }
  return out;
}

const toKey = (file: string) => relative(SRC, file).split(sep).join('/');

/** Tables whose entity carries a tenant relation or tenant column. */
export function tenantOwnedTables(entityFiles: string[]): Set<string> {
  const tables = new Set<string>();
  for (const f of entityFiles) {
    const s = readFileSync(f, 'utf8');
    const m = /@Entity\(\s*['"]([a-z_0-9]+)['"]/.exec(s);
    if (!m) continue;
    if (/=>\s*Tenant\b/.test(s) || /\btenant_?[iI]d\b/.test(s)) {
      tables.add(m[1]);
    }
  }
  return tables;
}

/** SQL template literals in `source` that touch a tenant table with no tenant predicate. */
export function unscopedStatements(
  source: string,
  tenantTables: ReadonlySet<string>,
): string[] {
  const out: string[] = [];
  for (const m of source.matchAll(/`([^`]*)`/g)) {
    const sql = m[1];
    if (!/\b(SELECT|UPDATE|DELETE|INSERT)\b/.test(sql)) continue;
    const touched = [
      ...sql.matchAll(/\b(?:FROM|JOIN|UPDATE|INTO)\s+"?([a-z_0-9]+)"?/g),
    ]
      .map((t) => t[1])
      .filter((t) => tenantTables.has(t));
    if (touched.length === 0) continue;
    if (/tenant_?[iI]d/.test(sql)) continue;
    if (/\$\{[^}]*tenant[^}]*\}/i.test(sql)) continue;
    out.push(sql.trim().slice(0, 120));
  }
  return out;
}

describe('raw SQL on tenant-owned tables filters by tenant (SEC-01 ratchet)', () => {
  const tables = tenantOwnedTables(walk(join(SRC, 'entities')));
  const baseline: Record<string, BaselineEntry> = JSON.parse(
    readFileSync(BASELINE_FILE, 'utf8'),
  );

  const actual: Record<string, number> = {};
  let scanned = 0;
  for (const file of walk(SRC)) {
    const key = toKey(file);
    if (key.startsWith('migrations/') || key.startsWith('entities/')) continue;
    const source = readFileSync(file, 'utf8');
    scanned += (source.match(/\b(SELECT|UPDATE|DELETE|INSERT)\b/g) ?? [])
      .length;
    const hits = unscopedStatements(source, tables);
    if (hits.length > 0) actual[key] = hits.length;
  }

  it('the table registry and the scan are live (not silently matching nothing)', () => {
    for (const t of ['appointments', 'customers', 'payments', 'invoices']) {
      expect(tables.has(t)).toBe(true);
    }
    expect(tables.has('tenants')).toBe(false);
    expect(scanned).toBeGreaterThan(500);
  });

  it('no file has an unscoped statement beyond its reviewed baseline', () => {
    const grown = Object.entries(actual)
      .filter(([file, n]) => n > (baseline[file]?.count ?? 0))
      .map(
        ([file, n]) =>
          `${file}: ${n} unscoped (baseline ${baseline[file]?.count ?? 0}) — add the tenant predicate, or a reviewed baseline entry with a reason`,
      );
    expect(grown).toEqual([]);
  });

  it('the baseline is tight: fixed statements lower their count (ratchet)', () => {
    const stale = Object.entries(baseline)
      .filter(([file, e]) => (actual[file] ?? 0) < e.count)
      .map(
        ([file, e]) =>
          `${file}: baseline ${e.count}, now ${actual[file] ?? 0} — lower it (or remove the entry at 0)`,
      );
    expect(stale).toEqual([]);
  });

  it('every baseline entry carries a reason', () => {
    const missing = Object.entries(baseline)
      .filter(([, e]) => !e.reason || e.reason.trim().length < 10)
      .map(([file]) => file);
    expect(missing).toEqual([]);
  });

  describe('detector', () => {
    const t = new Set(['appointments', 'appointment_services']);
    it('flags a tenant table read with no tenant predicate', () => {
      expect(
        unscopedStatements(
          'q(`SELECT * FROM "appointments" WHERE id = $1`)',
          t,
        ),
      ).toHaveLength(1);
    });
    it('accepts either column spelling and a tenant-named interpolation', () => {
      expect(
        unscopedStatements(
          'q(`SELECT * FROM appointments a WHERE a."tenantId" = $1`); q(`UPDATE appointment_services SET x=1 WHERE tenant_id = $2`); q(`SELECT 1 FROM appointments WHERE ${tenantFilter}`)',
          t,
        ),
      ).toEqual([]);
    });
    it('ignores statements on tables that are not tenant-owned', () => {
      expect(
        unscopedStatements('q(`SELECT * FROM "cities" WHERE id = $1`)', t),
      ).toEqual([]);
    });
  });
});
