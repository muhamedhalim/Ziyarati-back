#!/usr/bin/env node
/**
 * P4-03 - migration safety lint for NEW or CHANGED migrations in a pull request.
 *
 *   node scripts/ci/check-migration-safety.cjs [--base <git-ref>]   (default origin/master)
 *   node scripts/ci/check-migration-safety.cjs --self-test
 *
 * Why: during a rolling deploy the PREVIOUS image keeps serving against the NEW schema, and a rollback runs
 * the old image against it again. So a migration must be additive (expand) in the release that introduces
 * it; the destructive half (contract) waits for a later release (docs: DEPLOYMENT.md "expand/contract").
 *
 * It fails when a migration ADDED or MODIFIED relative to the base:
 *   1. contains a destructive statement in `up()` without an explicit, reasoned opt-in comment
 *        // contract-phase: <ticket or reason>
 *      (DROP TABLE/COLUMN/CONSTRAINT/INDEX-of-live-table, RENAME, ALTER COLUMN ... TYPE, SET NOT NULL,
 *       TRUNCATE, DELETE FROM / UPDATE without WHERE is not detectable and is out of scope)
 *   1b. (infra readiness P1-5, 2026-12-14) contains a LOCK-HOLDING statement in `up()` on a table it did not
 *      create, without `// lock-ok: <reason>`: CREATE INDEX without CONCURRENTLY, FOREIGN KEY / CHECK without
 *      NOT VALID, DELETE / UPDATE without WHERE. The runner bounds the lock WAIT (5 s lock_timeout, see
 *      config/run-migrations-with-lock.ts); this bounds what happens once the lock is HELD.
 *   2. is a NEW file whose timestamp is not newer than the newest migration already on the base (it would
 *      sort before migrations production has applied; the review of 1730058000000 is the live example).
 *
 * It is a lint, not proof: string matching cannot see dynamic SQL, and a green run is not a safety review.
 * It never touches a database. Existing migrations are not re-judged (they are history).
 */
'use strict';

const { execFileSync } = require('node:child_process');
const { readFileSync } = require('node:fs');
const path = require('node:path');

const DESTRUCTIVE = [
  [/\bDROP\s+TABLE\b/i, 'DROP TABLE'],
  [/\bDROP\s+COLUMN\b/i, 'DROP COLUMN'],
  [/\bDROP\s+CONSTRAINT\b/i, 'DROP CONSTRAINT'],
  [/\bRENAME\s+(TO|COLUMN|CONSTRAINT)\b/i, 'RENAME'],
  [/\bALTER\s+COLUMN\s+\S+\s+(SET\s+DATA\s+)?TYPE\b/i, 'ALTER COLUMN ... TYPE'],
  [/\bSET\s+NOT\s+NULL\b/i, 'SET NOT NULL'],
  [/\bTRUNCATE\b/i, 'TRUNCATE'],
  [/\bDROP\s+SCHEMA\b/i, 'DROP SCHEMA'],
];
const OPT_IN = /\/\/[ \t]*contract-phase:[ \t]*\S+/;

// Infra readiness P1-5 (specs/023 §13): statements that are additive but hold a table lock for a scan or a
// rewrite, so a busy table stalls the API while they run (each migration is one transaction). Not judged on
// a table the same migration creates (it is empty). Opt-in for a reviewed case, e.g. a table known to hold
// a few hundred rows:   // lock-ok: <reason>
const LOCK_OPT_IN = /\/\/[ \t]*lock-ok:[ \t]*\S+/;
const IDENT = String.raw`(?:"?\w+"?\.)?"?(\w+)"?`;
// The rest of ONE statement: identifiers ("x") and literals ('x') occur inside it; it ends at a backtick (end
// of the template string), a semicolon, or a quote that closes the query argument.
const STMT_REST = String.raw`[^;\x60]*?(?=[;\x60]|'\s*[),]|$)`;

function lockProblems(code) {
  const sql = code.replace(/\s+/g, ' ');
  const created = new Set(
    [...sql.matchAll(new RegExp(String.raw`\bCREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?${IDENT}`, 'gi'))].map((m) => m[1].toLowerCase()),
  );
  const hits = [];
  const idx = new RegExp(String.raw`\bCREATE\s+(?:UNIQUE\s+)?INDEX\s+(CONCURRENTLY\s+)?(?:IF\s+NOT\s+EXISTS\s+)?(?:"?\w+"?\s+)?ON\s+(?:ONLY\s+)?${IDENT}`, 'gi');
  for (const m of sql.matchAll(idx)) {
    if (!m[1] && !created.has(m[2].toLowerCase())) hits.push(`CREATE INDEX on existing table ${m[2]} without CONCURRENTLY (blocks writes; use CONCURRENTLY with transaction = false)`);
  }
  const con = new RegExp(String.raw`\bALTER\s+TABLE\s+(?:IF\s+EXISTS\s+)?(?:ONLY\s+)?${IDENT}\s+ADD\s+CONSTRAINT\s+"?\w+"?\s+(FOREIGN\s+KEY|CHECK)\b(${STMT_REST})`, 'gi');
  for (const m of sql.matchAll(con)) {
    if (!created.has(m[1].toLowerCase()) && !/\bNOT\s+VALID\b/i.test(m[3])) {
      hits.push(`${m[2].toUpperCase()} constraint on existing table ${m[1]} without NOT VALID (validating scan under lock; add NOT VALID, VALIDATE in a later statement)`);
    }
  }
  for (const m of sql.matchAll(new RegExp(String.raw`\bDELETE\s+FROM\s+${IDENT}(${STMT_REST})`, 'gi'))) {
    if (!/\bWHERE\b/i.test(m[2])) hits.push(`DELETE FROM ${m[1]} without WHERE (whole table in one transaction; batch it in a job)`);
  }
  for (const m of sql.matchAll(new RegExp(String.raw`\bUPDATE\s+${IDENT}\s+SET\b(${STMT_REST})`, 'gi'))) {
    if (!/\bWHERE\b/i.test(m[2])) hits.push(`UPDATE ${m[1]} without WHERE (whole-table rewrite in one transaction; batch it in a job)`);
  }
  return hits;
}

/** The text of `up()` only: `down()` is allowed to be destructive (it reverses the expand). */
function upBody(source) {
  const up = source.search(/\basync\s+up\s*\(/);
  if (up === -1) return source;
  const down = source.search(/\basync\s+down\s*\(/);
  return down > up ? source.slice(up, down) : source.slice(up);
}

/** Pure analysis of one migration's source. Returns an array of problem strings. */
function analyze(source) {
  const problems = [];
  const body = upBody(source);
  // Ignore comments so a doc line that merely mentions "DROP COLUMN" does not trip it.
  const code = body
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/(^|[^:])\/\/.*$/gm, '$1');
  const hits = DESTRUCTIVE.filter(([re]) => re.test(code)).map(([, label]) => label);
  if (hits.length > 0 && !OPT_IN.test(source)) {
    problems.push(
      `destructive statement(s) in up(): ${hits.join(', ')}. Ship the expand step now and the contract step in a later release, ` +
        `or annotate with "// contract-phase: <ticket/reason>" once the previous image no longer needs the old shape.`,
    );
  }
  const locks = lockProblems(code);
  if (locks.length > 0 && !LOCK_OPT_IN.test(source)) {
    problems.push(
      `lock-holding statement(s) in up(): ${locks.join('; ')}. Or, for a table known to be small, annotate with "// lock-ok: <reason>".`,
    );
  }
  return problems;
}

function timestampOf(file) {
  const m = /^(\d{13})-/.exec(path.basename(file));
  return m ? Number(m[1]) : null;
}

function git(args) {
  return execFileSync('git', args, { encoding: 'utf8' }).trim();
}

function selfTest() {
  let failed = 0;
  const t = (name, cond) => {
    console.log(`${cond ? 'ok  ' : 'FAIL'} - ${name}`);
    if (!cond) failed += 1;
  };
  const migration = (up, down = 'DROP TABLE "x"') =>
    `export class X { public async up(q) { ${up} } public async down(q) { ${down} } }`;
  t('additive migration passes', analyze(migration('await q.query(`ALTER TABLE a ADD COLUMN b int`)')).length === 0);
  t('DROP COLUMN in up() fails', analyze(migration('await q.query(`ALTER TABLE a DROP COLUMN b`)')).length === 1);
  t('RENAME fails', analyze(migration('await q.query(`ALTER TABLE a RENAME COLUMN b TO c`)')).length === 1);
  t('column type change fails', analyze(migration('await q.query(`ALTER TABLE a ALTER COLUMN b TYPE bigint`)')).length === 1);
  t('SET NOT NULL fails', analyze(migration('await q.query(`ALTER TABLE a ALTER COLUMN b SET NOT NULL`)')).length === 1);
  t('TRUNCATE fails', analyze(migration('await q.query(`TRUNCATE a`)')).length === 1);
  t('a destructive down() is fine', analyze(migration('await q.query(`ALTER TABLE a ADD COLUMN b int`)', 'await q.query(`ALTER TABLE a DROP COLUMN b`)')).length === 0);
  t(
    'an explicit contract-phase annotation with a reason passes',
    analyze('// contract-phase: ZT-123 previous image no longer reads b\n' + migration('await q.query(`ALTER TABLE a DROP COLUMN b`)')).length === 0,
  );
  t(
    'an annotation with no reason does not count',
    analyze('// contract-phase:\n' + migration('await q.query(`ALTER TABLE a DROP COLUMN b`)')).length === 1,
  );
  t('a comment that merely mentions DROP COLUMN is ignored', analyze(migration('// previously did DROP COLUMN b\n await q.query(`SELECT 1`)')).length === 0);
  // P1-5 lock rules
  t('plain CREATE INDEX on an existing table fails', analyze(migration('await q.query(`CREATE INDEX "IDX_a" ON "users" ("a")`)')).length === 1);
  t('CREATE INDEX CONCURRENTLY passes', analyze(migration('await q.query(`CREATE INDEX CONCURRENTLY IF NOT EXISTS "IDX_a" ON "users" ("a")`)')).length === 0);
  t(
    'a new table may get plain indexes and validated FKs',
    analyze(migration('await q.query(`CREATE TABLE "jobs" ("id" uuid, "c" uuid)`); await q.query(`CREATE INDEX "IDX_j" ON "jobs" ("c")`); await q.query(`ALTER TABLE "jobs" ADD CONSTRAINT "FK_j" FOREIGN KEY ("c") REFERENCES "clinics"("id")`)')).length === 0,
  );
  t('FK on an existing table without NOT VALID fails', analyze(migration('await q.query(`ALTER TABLE "orders" ADD CONSTRAINT "FK_o" FOREIGN KEY ("c") REFERENCES "clinics"("id")`)')).length === 1);
  t('FK with NOT VALID passes (quoted identifiers inside the statement)', analyze(migration('await q.query(`ALTER TABLE "orders" ADD CONSTRAINT "FK_o" FOREIGN KEY ("c") REFERENCES "clinics"("id") NOT VALID`)')).length === 0);
  t('UPDATE without WHERE fails', analyze(migration('await q.query(`UPDATE "users" SET "flag" = true`)')).length === 1);
  t('UPDATE with WHERE passes', analyze(migration('await q.query(`UPDATE "orders" SET "status" = \'x\' WHERE "id" = $1`, [id])')).length === 0);
  t('DELETE without WHERE fails', analyze(migration('await q.query(`DELETE FROM "sessions"`)')).length === 1);
  t('lock-ok with a reason passes', analyze('// lock-ok: whatsapp_accounts holds one row per clinic\n' + migration('await q.query(`UPDATE "whatsapp_accounts" SET "x" = now()`)')).length === 0);
  t('lock-ok does not waive a destructive statement', analyze('// lock-ok: small\n' + migration('await q.query(`ALTER TABLE a DROP COLUMN b`)')).length === 1);
  t('timestamp parsing', timestampOf('src/migrations/1730160100000-Foo.ts') === 1730160100000 && timestampOf('x/readme.md') === null);
  if (failed > 0) {
    console.error(`${failed} self-test case(s) failed`);
    process.exit(1);
  }
  console.log('self-test OK');
}

function main() {
  const args = process.argv.slice(2);
  if (args.includes('--self-test')) return selfTest();
  const baseIdx = args.indexOf('--base');
  const base = baseIdx >= 0 ? args[baseIdx + 1] : 'origin/master';

  try {
    git(['rev-parse', '--verify', `${base}^{commit}`]);
  } catch {
    // No base to compare with (shallow clone, first push): say so loudly rather than pass silently.
    console.error(`cannot resolve base "${base}"; fetch it (fetch-depth: 0) so new migrations can be judged`);
    process.exit(2);
  }

  const changed = git(['diff', '--name-status', '--diff-filter=AM', `${base}...HEAD`, '--', 'src/migrations'])
    .split('\n')
    .filter(Boolean)
    .map((l) => l.split('\t'))
    .filter(([, f]) => f && /\.ts$/.test(f) && !/\.spec\.ts$/.test(f));

  if (changed.length === 0) {
    console.log('No new or changed migrations.');
    return;
  }

  const onBase = git(['ls-tree', '-r', '--name-only', base, '--', 'src/migrations'])
    .split('\n')
    .map(timestampOf)
    .filter((n) => n !== null);
  const newest = onBase.length ? Math.max(...onBase) : 0;

  let failed = false;
  for (const [status, file] of changed) {
    const problems = analyze(readFileSync(file, 'utf8'));
    const ts = timestampOf(file);
    if (status === 'A' && (ts === null || ts <= newest)) {
      problems.push(
        `new migration timestamp ${ts} is not newer than the newest migration on ${base} (${newest}); it would sort before migrations already applied in production`,
      );
    }
    if (problems.length === 0) {
      console.log(`ok   ${file}`);
      continue;
    }
    failed = true;
    for (const p of problems) console.error(`FAIL ${file}: ${p}`);
  }
  if (failed) process.exit(1);
}

if (require.main === module) main();
module.exports = { analyze, upBody, timestampOf };
