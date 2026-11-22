/**
 * Spec 018 (T039, constitution LXXVI): the invoice balance rule
 * `max(total − credited − (paid − returned), 0)` has exactly TWO authorities —
 * `invoice-collection.ts` (the stored value, written by `syncInvoiceBalance`) and the
 * as-of-a-past-date recomputation in `invoice-queries.ts` (pinned to the stored value by a
 * parity test in `receivables.real-data.spec.ts`). A third copy anywhere else in `src` is how the
 * old duplicated rules drifted apart, so it fails here.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';

const SRC = join(__dirname, '..', '..');

/** `GREATEST(` / `Math.max(` over a total and a paid / refunded / credited amount. */
const BALANCE_RULE =
  /(GREATEST|Math\.max)\s*\([^;]{0,300}?(total_amount|totalCents|\btotal\b)[^;]{0,300}?(paid|returned|credited|refunded|collected)/s;

const AUTHORITIES = new Set([
  ['modules', 'payments', 'invoice-collection.ts'].join(sep),
  ['modules', 'payments', 'invoice-queries.ts'].join(sep),
]);

function sourceFiles(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) sourceFiles(path, out);
    else if (
      /\.ts$/.test(entry.name) &&
      !/\.(spec|test)\.ts$/.test(entry.name)
    ) {
      out.push(path);
    }
  }
  return out;
}

describe('invoice balance rule — one source (T039)', () => {
  const files = sourceFiles(SRC).map((p) => relative(SRC, p));

  it('is found in the two authorities and nowhere else in src', () => {
    const hits = files.filter((f) =>
      BALANCE_RULE.test(readFileSync(join(SRC, f), 'utf8')),
    );
    expect(hits.sort()).toEqual([...AUTHORITIES].sort());
  });

  it('the old helpers that carried a second copy are gone', () => {
    for (const f of files) {
      const text = readFileSync(join(SRC, f), 'utf8');
      expect(text).not.toMatch(/\bbalanceDueCents\s*\(/);
      expect(text).not.toMatch(/\bderivePaymentStatus\s*\(/);
    }
  });
});
