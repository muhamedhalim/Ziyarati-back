import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

/**
 * S-14 guard (architecture audit 2026-12, task 3.4). `env.validation.ts` is the
 * one list of the variables this service reads: a `process.env.X` read of a
 * name the schema does not declare is a setting nobody validates, documents or
 * can find. This spec fails on any such read.
 *
 * The allow-list holds names that are not operator configuration of the
 * running app; each says why.
 */
const SRC_ROOT = join(__dirname, '..');

const NOT_APP_CONFIG: Record<string, string> = {
  E2E_THROTTLE_LIMIT: 'test-only: read solely when NODE_ENV=test (app.module)',
  ECS_CONTAINER_METADATA_URI_V4:
    'injected by the ECS agent, not by an operator',
  TZ: 'process time zone, pinned by process-timezone.ts itself',
  PROCESS_ROLE: 'set by worker.ts at start-up, never by an operator',
  MIGRATION_DDL_LOCK_TIMEOUT: 'migration CLI only (run-migrations-with-lock)',
  FINANCE_MIGRATION_FORCE_DOWN: 'migration down-guard, CLI only',
  NPHIES_MIGRATION_FORCE_DOWN: 'migration down-guard, CLI only',
  PHONE_BACKFILL_DRY_RUN: 'one-off migration switch, CLI only',
  PG_DUMP_PATH: 'demo-reset maintenance script only',
  RTL_CLINIC_ADMIN_EMAIL: 'RTL fixture seeder only',
  RTL_CLINIC_ADMIN_PASSWORD: 'RTL fixture seeder only',
  RTL_RECEPTIONIST_EMAIL: 'RTL fixture seeder only',
  RTL_RECEPTIONIST_PASSWORD: 'RTL fixture seeder only',
};

function listSourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) out.push(...listSourceFiles(full));
    else if (full.endsWith('.ts') && !full.endsWith('.spec.ts')) out.push(full);
  }
  return out;
}

/** Names read as `process.env.X` or `process.env['X']`, comment lines ignored. */
export function envNamesRead(text: string): string[] {
  const names = new Set<string>();
  text = text.replace(/^\s*(\/\/|\*).*$/gm, '');
  const re =
    /process\.env(?:\.([A-Z][A-Z0-9_]*)|\[['"]([A-Z][A-Z0-9_]*)['"]\])/g;
  for (const m of text.matchAll(re)) names.add(m[1] ?? m[2]);
  return [...names];
}

describe('every process.env read is declared in env.validation.ts (S-14)', () => {
  const schema = readFileSync(join(__dirname, 'env.validation.ts'), 'utf8');
  const declared = (name: string) =>
    new RegExp(`^\\s*${name}\\s*:`, 'm').test(schema);

  it('reads both spellings (control)', () => {
    expect(
      envNamesRead(
        "process.env.FOO_BAR ?? process.env['BAZ'] ?? env.X\n// process.env.NOTE",
      ),
    ).toEqual(['FOO_BAR', 'BAZ']);
  });

  it('has no undeclared read outside the allow-list', () => {
    const undeclared: string[] = [];
    for (const file of listSourceFiles(SRC_ROOT)) {
      for (const name of envNamesRead(readFileSync(file, 'utf8'))) {
        if (declared(name) || name in NOT_APP_CONFIG) continue;
        undeclared.push(
          `${name} (${relative(SRC_ROOT, file).replace(/\\/g, '/')})`,
        );
      }
    }
    // Declare the variable in env.validation.ts (shape only; the call site
    // keeps its default) and document it in .env.example.
    expect(undeclared).toEqual([]);
  });

  it('the allow-list carries no name that has since been declared', () => {
    expect(Object.keys(NOT_APP_CONFIG).filter(declared)).toEqual([]);
  });
});
