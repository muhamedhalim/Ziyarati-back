/**
 * R2-14 (019 audit, application audit §9) — static guard against SQL-injection regressions.
 *
 * User values must reach SQL only as bind parameters (`$1`, `:name`). A template literal that
 * builds SQL may interpolate only:
 *   1. a constant: an UPPER_SNAKE identifier or member (`COLLECTED_PAYMENT_STATUSES_SQL`,
 *      `L.INTERVAL_MAX_MINUTES`, `InvoiceStatus.VOID`), which cannot carry request data; or
 *   2. an expression recorded in `sql-interpolation.baseline.json` for that file. Every baseline
 *      entry was swept once (2026-11-23): fragments built from allow-listed column maps, ternaries
 *      between fixed strings, placeholder positions, clamped numbers, quoted catalogue
 *      identifiers. The counts are a ceiling.
 *
 * A NEW interpolation anywhere fails this test. Fix it by passing the value as a parameter; if it
 * really is a fixed fragment, add it to the baseline in the same pull request with the reason in
 * the review (reviewers: check where the value comes from).
 *
 * Scope: every non-spec `src/**\/*.ts` outside `src/migrations` (migrations run as the owner from
 * code, never with request data). A template counts as SQL when its text contains a SQL keyword,
 * or when it is passed straight to `.query()` or a TypeORM query-builder clause method.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import {
  CONSTANT,
  scanSqlInterpolations,
  type Counts,
} from './sql-interpolation-scan';

const BASELINE_FILE = path.join(__dirname, 'sql-interpolation.baseline.json');

describe('R2-14: SQL template interpolation guard', () => {
  const baseline = JSON.parse(fs.readFileSync(BASELINE_FILE, 'utf8')) as {
    files: Counts;
  };
  const current = scanSqlInterpolations();

  it('finds SQL templates at all (the scan must not pass vacuously)', () => {
    const total = Object.values(current).reduce(
      (n, f) => n + Object.values(f).reduce((a, b) => a + b, 0),
      0,
    );
    expect(total).toBeGreaterThan(100);
  });

  it('every interpolated SQL expression is a constant or a reviewed baseline entry', () => {
    const violations: string[] = [];
    for (const [file, exprs] of Object.entries(current)) {
      for (const [expr, count] of Object.entries(exprs)) {
        const allowed = baseline.files[file]?.[expr] ?? 0;
        if (count > allowed) {
          violations.push(
            `${file}: \${${expr}} appears ${count}x (reviewed: ${allowed}x)`,
          );
        }
      }
    }
    if (violations.length > 0) {
      throw new Error(
        'New value(s) interpolated into SQL. Pass request data as a bind parameter ($n / :name);\n' +
          'add a FIXED fragment to test/security/sql-interpolation.baseline.json only after review.\n' +
          violations.join('\n'),
      );
    }
  });

  it('treats constants as safe and request-shaped values as violations', () => {
    expect(CONSTANT.test('COLLECTED_PAYMENT_STATUSES_SQL')).toBe(true);
    expect(CONSTANT.test('L.INTERVAL_MAX_MINUTES')).toBe(true);
    expect(CONSTANT.test('InvoiceStatus.VOID')).toBe(true);
    expect(CONSTANT.test('dto.search')).toBe(false);
    expect(CONSTANT.test('req.query.sort')).toBe(false);
    expect(CONSTANT.test('name')).toBe(false);
  });

  it('flags a new interpolation of request data in a scanned file', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sqlguard-'));
    try {
      fs.writeFileSync(
        path.join(tmp, 'bad.service.ts'),
        [
          'export async function find(repo: any, dto: { search: string }) {',
          "  return repo.query(`SELECT * FROM users WHERE name = '${dto.search}'`);",
          '}',
          'export function qb(q: any, col: string) {',
          '  return q.andWhere(`${col} = :v`, { v: 1 }).andWhere(`x = ${STATUS_SQL}`);',
          '}',
          'const STATUS_SQL = "1";',
        ].join('\n'),
      );
      const found = scanSqlInterpolations(tmp);
      expect(found['bad.service.ts']).toEqual({ 'dto.search': 1, col: 1 });
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
