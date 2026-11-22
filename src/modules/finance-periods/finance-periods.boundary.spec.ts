import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * Layering guard (spec 018, R1, CHK007).
 *
 * The finance-periods LEAF files are plain functions that every finance write
 * path may import. They must never import upward — analytics, treasury,
 * expenses, compensation, or the `FinancePeriodsModule` orchestrator — or the
 * graph becomes cyclic (the month-close orchestrator is the ONLY code that
 * depends on analytics and compensation).
 */
export const LEAF_FILES = [
  'period-lock.ts',
  'finance-settings.ts',
  'closed-snapshot.ts',
  'approval-policy.ts',
  'finance-currency.ts',
  'finance-transitions.ts',
];

/** Import specifiers that point at a finance module or the orchestrator. */
export const FORBIDDEN_IMPORT =
  /(^|\/)(analytics|treasury|expenses|staff\/compensation|compensation)(\/|$)|finance-periods\.(module|service|controller)|finance-settings\.controller/;

export function importsOf(source: string): string[] {
  const out: string[] = [];
  const re =
    /(?:import|export)\s[^'"]*?from\s+['"]([^'"]+)['"]|import\(\s*['"]([^'"]+)['"]\s*\)|require\(\s*['"]([^'"]+)['"]\s*\)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(source))) out.push(m[1] ?? m[2] ?? m[3]);
  return out;
}

export function forbiddenImports(source: string): string[] {
  return importsOf(source).filter((spec) => FORBIDDEN_IMPORT.test(spec));
}

describe('finance-periods leaf layering', () => {
  const dir = __dirname;

  it.each(LEAF_FILES)('%s exists', (file) => {
    expect(readdirSync(dir)).toContain(file);
  });

  it.each(LEAF_FILES)(
    '%s imports no finance module and no orchestrator',
    (file) => {
      const source = readFileSync(join(dir, file), 'utf8');
      expect(forbiddenImports(source)).toEqual([]);
    },
  );

  it('the guard itself detects an upward import (deliberate failing fixture)', () => {
    const bad = [
      "import { X } from '../analytics/financial-analytics.service';",
      "import { Y } from '../treasury/treasury-movements';",
      "import { Z } from '../expenses/expenses.service';",
      "import { C } from '../staff/compensation/compensation-earning';",
      "import { F } from './finance-periods.service';",
      "const lazy = import('../analytics/x');",
    ].join('\n');
    expect(forbiddenImports(bad)).toHaveLength(6);
  });

  it('the guard allows the neutral dependencies the leaves really use', () => {
    const fine = [
      "import type { EntityManager } from 'typeorm';",
      "import { AppError, ErrorCode } from '../../common/errors';",
      "import { SUPPORTED_PAYMENT_CURRENCIES } from '../payments/payments.constants';",
      "import { roundHalfUpCents } from '../../common/utils/money.util';",
    ].join('\n');
    expect(forbiddenImports(fine)).toEqual([]);
  });
});
