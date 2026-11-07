/**
 * Source-scan guard (CQ-02): hand-written payment-status lists are how the
 * platform dashboard's gross figure drifted from the finance page. Every
 * `status IN (...)` over payments must come from `payment-status-sql.ts`.
 *
 * Migrations are history and keep their literals; specs may assert on SQL text.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';

const SRC = join(__dirname, '..', '..');
const ALLOWED = new Set([
  join('modules', 'payments', 'payment-status-sql.ts'),
]);
// a quoted PAID list that continues with PARTIALLY_REFUNDED = a payment-status set
const INLINE = /'PAID'\s*,\s*'PARTIALLY_REFUNDED'/;

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) {
      if (name === 'migrations' || name === 'node_modules') continue;
      walk(p, out);
    } else if (p.endsWith('.ts') && !p.endsWith('.spec.ts')) out.push(p);
  }
  return out;
}

describe('payment status lists are defined once (CQ-02)', () => {
  const offenders = walk(SRC)
    .filter((f) => !ALLOWED.has(relative(SRC, f)))
    .flatMap((f) =>
      readFileSync(f, 'utf8')
        .split(/\r?\n/)
        .map((line, i) => ({ f: relative(SRC, f).split(sep).join('/'), n: i + 1, line }))
        .filter((x) => INLINE.test(x.line)),
    );

  it('no inline PAID/PARTIALLY_REFUNDED list outside payment-status-sql.ts', () => {
    expect(offenders.map((o) => `${o.f}:${o.n}`)).toEqual([]);
  });

  it('the guard can fail: it recognises both quoting styles it forbids', () => {
    expect(INLINE.test("status IN ('PAID', 'PARTIALLY_REFUNDED')")).toBe(true);
    expect(INLINE.test("['PAID','PARTIALLY_REFUNDED','REFUNDED']")).toBe(true);
    expect(INLINE.test('status IN (${COLLECTED_PAYMENT_STATUSES_SQL})')).toBe(false);
  });
});
