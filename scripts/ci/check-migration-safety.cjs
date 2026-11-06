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
