import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

/**
 * Indexing audit 2026-12-09, finding D-03.
 *
 * Several `OnApplicationBootstrap` services re-issue `CREATE INDEX IF NOT
 * EXISTS` on every boot. If a migration DROPs one of those names, the next boot
 * silently re-creates it, so the drop never sticks (and `IF NOT EXISTS` matches
 * by name only, so a changed definition never lands either).
 *
 * This spec fails when an index whose final migration DDL (by migration
 * timestamp, within `up()`) is a DROP is still created by any non-migration
 * source file. Retiring a bootstrap-owned index therefore needs its bootstrap
 * statement removed in the same change.
 *
 * Limits: it reads literal index names only. Names built at runtime (loops over
 * arrays, template variables) are not seen, so write the retired name literally
 * in the DROP.
 */
const SRC = join(__dirname, '..');
const MIGRATIONS = __dirname;

const CREATE_RE =
  /CREATE\s+(?:UNIQUE\s+)?INDEX\s+(?:CONCURRENTLY\s+)?(?:IF\s+NOT\s+EXISTS\s+)?(?:"?public"?\.)?"?([A-Za-z_][\w]*)"?/gi;
const DROP_RE =
  /DROP\s+INDEX\s+(?:CONCURRENTLY\s+)?(?:IF\s+EXISTS\s+)?(?:"?public"?\.)?"?([A-Za-z_][\w]*)"?/gi;

function walk(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    const p = join(dir, entry);
    if (statSync(p).isDirectory()) walk(p, out);
    else if (p.endsWith('.ts') && !p.endsWith('.spec.ts')) out.push(p);
  }
  return out;
}

/**
 * The forward-path text of a migration: the whole file minus the body of its
 * `down()` method (found by brace matching), so helpers that `up()` calls,
 * wherever they are defined, are still seen.
 */
function upBody(source: string): string {
  const down = source.search(/\basync\s+down\s*\(/);
  if (down < 0) return source;
  const open = source.indexOf('{', source.indexOf(')', down));
  let depth = 0;
  for (let i = open; i < source.length; i++) {
    if (source[i] === '{') depth++;
    else if (source[i] === '}' && --depth === 0)
      return source.slice(0, down) + source.slice(i + 1);
  }
  return source.slice(0, down);
}

/** Index name → last DDL verb ('CREATE' | 'DROP') across all migration up() bodies, in timestamp order. */
export function migrationIndexFates(): Map<string, 'CREATE' | 'DROP'> {
  const fates = new Map<string, 'CREATE' | 'DROP'>();
  const files = readdirSync(MIGRATIONS)
    .filter((f) => /^\d+-.*\.ts$/.test(f) && !f.endsWith('.spec.ts'))
    .sort((a, b) => Number(a.split('-')[0]) - Number(b.split('-')[0]));
  for (const f of files) {
    const body = upBody(readFileSync(join(MIGRATIONS, f), 'utf8'));
    const events: Array<{ at: number; name: string; verb: 'CREATE' | 'DROP' }> =
      [];
    for (const m of body.matchAll(CREATE_RE))
      events.push({ at: m.index!, name: m[1], verb: 'CREATE' });
    for (const m of body.matchAll(DROP_RE))
      events.push({ at: m.index!, name: m[1], verb: 'DROP' });
    events
      .sort((a, b) => a.at - b.at)
      .forEach((e) => fates.set(e.name, e.verb));
  }
  return fates;
}

/** Index name → files outside src/migrations that issue `CREATE INDEX IF NOT EXISTS` for it. */
export function bootstrapCreatedIndexes(): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const file of walk(SRC)) {
    if (file.startsWith(MIGRATIONS)) continue;
    const text = readFileSync(file, 'utf8');
    for (const m of text.matchAll(CREATE_RE)) {
      if (!/IF\s+NOT\s+EXISTS/i.test(m[0])) continue;
      const list = out.get(m[1]) ?? [];
      list.push(file.slice(SRC.length + 1));
      out.set(m[1], list);
    }
  }
  return out;
}

describe('bootstrap index ownership (indexing audit D-03)', () => {
  it('no bootstrap re-creates an index that a migration has retired', () => {
    const fates = migrationIndexFates();
    const offenders = [...bootstrapCreatedIndexes()]
      .filter(([name]) => fates.get(name) === 'DROP')
      .map(([name, files]) => `${name} (re-created by ${files.join(', ')})`);
    expect(offenders).toEqual([]);
  });

  it('migrations own every index a bootstrap re-asserts (no bootstrap-only index)', () => {
    // Bootstraps may only RE-ASSERT an index a migration creates (dev used to
    // boot with synchronize). An index that only a bootstrap creates is a
    // schema change outside the migration history: a fresh database built
    // from migrations alone would lack it, and no migration could retire it.
    const fates = migrationIndexFates();
    const orphans = [...bootstrapCreatedIndexes()]
      .filter(([name]) => fates.get(name) !== 'CREATE')
      .map(([name, files]) => `${name} (only in ${files.join(', ')})`);
    expect(orphans).toEqual([]);
  });

  it('sees the R-01 retirement: idx_customers_tenant_created is dropped and no bootstrap creates it', () => {
    expect(migrationIndexFates().get('idx_customers_tenant_created')).toBe(
      'DROP',
    );
    expect(bootstrapCreatedIndexes().has('idx_customers_tenant_created')).toBe(
      false,
    );
  });

  it('still sees bootstrap-owned indexes (the scanner is not vacuous)', () => {
    const created = bootstrapCreatedIndexes();
    expect(created.has('idx_payments_revenue')).toBe(true);
    expect(created.size).toBeGreaterThan(20);
  });
});
