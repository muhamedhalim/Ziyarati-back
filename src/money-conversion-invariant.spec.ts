import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

/**
 * D-01 guard (architecture audit 2026-12, task 3.1). `common/utils/money.util.ts`
 * is the one definition of "major units <-> minor units" (`toCents` /
 * `fromCents`) and 2-dp rounding (`round2`): it is the file that must change
 * if a 3-decimal currency is ever enabled. A private `Math.round(x * 100)` in a
 * feature module would silently keep the old rule, so this spec fails on any
 * new one.
 *
 * The allow-list holds the few `× 100` roundings that are NOT money (a
 * percentage, a ratio, a load average); each entry names its reason and its
 * exact count, so a money conversion cannot hide next to them.
 */
const SRC_ROOT = __dirname;
const SCANNED = ['modules', 'worker'];

const NOT_MONEY: Record<string, { count: number; reason: string }> = {
  'modules/ai/knowledge/clinic-knowledge-template.ts': {
    count: 1,
    reason: 'percentage of knowledge fields filled',
  },
  'modules/analytics/advanced-analytics.service.ts': {
    count: 2,
    reason: 'sales-per-consultation ratio, not an amount',
  },
  'modules/expenses/expense-core.ts': {
    count: 1,
    reason: 'allocation percent -> basis points for allocateLargestRemainder',
  },
  'modules/platform-monitoring/monitoring.service.ts': {
    count: 2,
    reason: 'error-rate percent and CPU load average',
  },
  'modules/staff/compensation/compensation-calc.ts': {
    count: 1,
    reason:
      'term value units: PERCENT in hundredths of a percent (FIXED shares the ×100)',
  },
  'modules/subscription-billing/trial-engagement-admin.service.ts': {
    count: 1,
    reason: 'average engagement score',
  },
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

/** Every `Math.round(... * 100)` in one statement: a private ×100 conversion or rounding. */
export function privateHundredRoundings(text: string): number {
  return (text.match(/Math\.round\([^;]*?\*\s*100\s*\)/g) ?? []).length;
}

describe('money conversion invariant (D-01)', () => {
  it('detects the private patterns it is meant to catch', () => {
    expect(privateHundredRoundings('Math.round(Number(p.amount) * 100)')).toBe(
      1,
    );
    expect(privateHundredRoundings('Math.round(x*100) / 100')).toBe(1);
    expect(privateHundredRoundings('toCents(p.amount)')).toBe(0);
    expect(privateHundredRoundings('Math.round(minutes / 60)')).toBe(0);
  });

  it('no feature module rounds money with a private × 100', () => {
    const found: Record<string, number> = {};
    for (const root of SCANNED) {
      for (const file of listSourceFiles(join(SRC_ROOT, root))) {
        const n = privateHundredRoundings(readFileSync(file, 'utf8'));
        if (n) found[relative(SRC_ROOT, file).replace(/\\/g, '/')] = n;
      }
    }
    const expected = Object.fromEntries(
      Object.entries(NOT_MONEY).map(([f, v]) => [f, v.count]),
    );
    // A new hit, or a changed count in an allow-listed file, fails here:
    // use toCents / fromCents / round2 from common/utils/money.util instead.
    expect(found).toEqual(expected);
  });
});
