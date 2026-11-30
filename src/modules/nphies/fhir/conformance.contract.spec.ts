import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'fs';
import { dirname, join } from 'path';

import { IG_CONFORMANCE_ROWS } from './conformance-map';

/**
 * IG conformance aggregate (spec 020, T197; IG-CHK039/040/044/045/046/047; Principle XCVII). Verifies that every
 * IG-CHK row has at least one automated test (present, with its marker) or an explicit BLOCKED reason, and
 * writes the CI artefact `coverage/nphies-ig-conformance-report.md`.
 */
const ROOT = join(__dirname, '..'); // src/modules/nphies
const REPORT = join(
  __dirname,
  '..',
  '..',
  '..',
  '..',
  'coverage',
  'nphies-ig-conformance-report.md',
);

describe('IG conformance (T197)', () => {
  it('lists IG-CHK001..IG-CHK047 exactly once each', () => {
    const ids = IG_CONFORMANCE_ROWS.map((r) => r.id);
    const expected = Array.from(
      { length: 47 },
      (_, i) => `IG-CHK${String(i + 1).padStart(3, '0')}`,
    );
    expect(ids).toEqual(expected);
  });

  it('every row has a test or a BLOCKED reason; every named test exists with its marker', () => {
    const problems: string[] = [];
    for (const row of IG_CONFORMANCE_ROWS) {
      if ('blocked' in row) {
        if (!/^(BLOCKED|EXT)/.test(row.blocked))
          problems.push(`${row.id}: reason must start BLOCKED or EXT`);
        continue;
      }
      if (row.tests.length === 0)
        problems.push(`${row.id}: no test and not blocked`);
      for (const t of row.tests) {
        const p = join(ROOT, t.file);
        if (!existsSync(p)) problems.push(`${row.id}: missing ${t.file}`);
        else if (!readFileSync(p, 'utf8').includes(t.marker))
          problems.push(`${row.id}: marker "${t.marker}" not in ${t.file}`);
      }
    }
    expect(problems).toEqual([]);
  });

  it('writes the CI report mapping every IG row to a test or BLOCKED', () => {
    const lines = [
      '# NPHIES IG conformance report (T197)',
      '',
      '| Row | Rule | Status | Tests / reason |',
      '|---|---|---|---|',
    ];
    let covered = 0;
    let blocked = 0;
    for (const r of IG_CONFORMANCE_ROWS) {
      if ('blocked' in r) {
        blocked++;
        lines.push(`| ${r.id} | ${r.title} | BLOCKED | ${r.blocked} |`);
      } else {
        covered++;
        lines.push(
          `| ${r.id} | ${r.title} | COVERED | ${r.tests.map((t) => t.file).join(', ')} |`,
        );
      }
    }
    lines.push(
      '',
      `Covered ${covered} of ${IG_CONFORMANCE_ROWS.length}; ${blocked} BLOCKED on an external answer.`,
    );
    mkdirSync(dirname(REPORT), { recursive: true });
    writeFileSync(REPORT, lines.join('\n') + '\n');
    expect(covered + blocked).toBe(47);
  });
});
