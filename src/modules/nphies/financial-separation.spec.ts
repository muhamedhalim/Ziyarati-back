import * as fs from 'node:fs';
import * as path from 'node:path';

/**
 * NPHIES spec 020, task T057 — financial separation (Principle XCV, owner decision 3).
 *
 * NPHIES records (claimed, approved and paid amounts, payment advice) are NOT cash. The NPHIES module must
 * never inject, import or write the payment ledger: `Payment`, `Refund`, `Transaction`, `TreasuryMovement`
 * and the other treasury tables, `PaymentReconciliationException`, the Tap gateway and tables, or the
 * `NET_COLLECTED_SQL` definition of collected revenue. This spec reads the module's source files and fails on
 * a forbidden import, a forbidden identifier or a forbidden table name in SQL, so the rule holds as code is
 * added. Spec files and the test-support folder are excluded: they may seed and clean rows for tests.
 */
const SRC = path.resolve(__dirname, '..', '..');
const NPHIES_DIR = path.resolve(SRC, 'modules', 'nphies');
const NPHIES_ENTITIES = path.resolve(SRC, 'entities', 'Nphies');

/**
 * Directories and files (resolved, without extension) that an NPHIES source file must never import.
 * `Invoice` and `InvoiceItem` are deliberately NOT forbidden: a claim item points at the patient invoice it
 * refers to (data-model D3). An invoice is the billing document, not the payment ledger; the ledger entities
 * below are the ones NPHIES may never touch.
 */
const ENTITIES = path.resolve(SRC, 'entities');
const FORBIDDEN_IMPORT_PREFIXES = [
  path.resolve(SRC, 'modules', 'payments'),
  path.resolve(SRC, 'modules', 'treasury'),
  path.resolve(SRC, 'modules', 'finance-periods'),
  path.resolve(SRC, 'modules', 'consultation-sales'),
  ...[
    'Payment',
    'Refund',
    'Transaction',
    'Settlement',
    'SettlementItem',
    'PaymentLink',
    'MerchantAccount',
    'PaymentReconciliationException',
  ].map((e) => path.resolve(ENTITIES, 'Payments', e)),
  path.resolve(ENTITIES, 'Finance'),
];

/** Identifiers that must not appear in NPHIES source (outside comments). */
const FORBIDDEN_IDENTIFIERS = [
  /\bPayment\b/,
  /\bRefund\b/,
  /\bTransaction\b/,
  /\bTreasuryMovement\b/,
  /\bTreasuryAccount\b/,
  /\bPaymentReconciliationException\b/,
  /\bNET_COLLECTED_SQL\b/,
  /\bCOLLECTED_PAYMENT_STATUSES\w*\b/,
  /\brecordCounterPayment\b/,
  /\brecordRefundMovement\b/,
  /\brecordCounterPaymentMovement\b/,
  /\bTapGateway\w*\b/,
  /\bTap[A-Z]\w*\b/,
];

/** Table names that NPHIES SQL must never read or write. */
const FORBIDDEN_TABLES = [
  'payments',
  'refunds',
  'transactions',
  'settlements',
  'settlement_items',
  'payment_links',
  'merchant_accounts',
  'payment_reconciliation_exceptions',
  'treasury_accounts',
  'treasury_movements',
  'treasury_movement_matches',
  'treasury_adjustments',
];

function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'test-support') continue;
      out.push(...sourceFiles(full));
    } else if (entry.name.endsWith('.ts') && !entry.name.endsWith('.spec.ts')) {
      out.push(full);
    }
  }
  return out;
}

/** Removes comments and string-free noise so a word in prose or a docblock does not count. */
function stripComments(text: string): string {
  return text
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:])\/\/.*$/gm, '$1');
}

export interface Violation {
  file: string;
  rule: string;
  detail: string;
}

export function findViolations(file: string, text: string): Violation[] {
  const rel = path.relative(SRC, file).split(path.sep).join('/');
  const code = stripComments(text);
  const found: Violation[] = [];

  // 1. imports (static `from '...'` and `import('...')`, `require('...')`)
  const importRe = /(?:from\s+|import\(\s*|require\(\s*)['"]([^'"]+)['"]/g;
  for (const m of code.matchAll(importRe)) {
    const spec = m[1];
    if (!spec.startsWith('.')) continue;
    const resolved = path.resolve(path.dirname(file), spec);
    if (
      FORBIDDEN_IMPORT_PREFIXES.some(
        (p) => resolved === p || resolved.startsWith(p + path.sep),
      )
    ) {
      found.push({ file: rel, rule: 'forbidden import', detail: spec });
    }
  }

  // 2. identifiers (in code, not in comments)
  for (const re of FORBIDDEN_IDENTIFIERS) {
    const hit = code.match(re);
    if (hit)
      found.push({ file: rel, rule: 'forbidden identifier', detail: hit[0] });
  }

  // 3. table names in SQL text
  for (const table of FORBIDDEN_TABLES) {
    const re = new RegExp(
      `(?:from|into|update|join|table)\\s+"?${table}"?(?![\\w])`,
      'i',
    );
    if (re.test(code))
      found.push({ file: rel, rule: 'forbidden table', detail: table });
  }
  return found;
}

describe('NPHIES financial separation (spec 020, T057)', () => {
  const files = [...sourceFiles(NPHIES_DIR), ...sourceFiles(NPHIES_ENTITIES)];

  it('scans the NPHIES providers, services, controllers and entities (not vacuous)', () => {
    const names = files.map((f) => path.basename(f));
    expect(files.length).toBeGreaterThan(30);
    expect(names).toContain('nphies.module.ts');
    expect(names).toContain('NphiesPaymentReconciliation.ts');
    expect(names).toContain('provider-profile.service.ts');
  });

  it('no NPHIES source imports, injects or writes the payment ledger, refunds, treasury, Tap or collected-revenue SQL', () => {
    const violations = files.flatMap((f) =>
      findViolations(f, fs.readFileSync(f, 'utf8')),
    );
    expect(violations).toEqual([]);
  });

  it('the NPHIES module does not import the payments or treasury Nest modules', () => {
    const moduleText = fs.readFileSync(
      path.join(NPHIES_DIR, 'nphies.module.ts'),
      'utf8',
    );
    const code = stripComments(moduleText);
    for (const forbidden of [
      'PaymentsModule',
      'TreasuryModule',
      'FinancePeriodsModule',
      'ConsultationSalesModule',
    ]) {
      expect(code).not.toContain(forbidden);
    }
  });

  describe('the scanner itself catches a violation (so a pass is meaningful)', () => {
    const fake = path.join(NPHIES_DIR, 'payments', 'fake.service.ts');

    it('allows the Invoice entity: a claim item points at the patient invoice (data-model D3)', () => {
      expect(
        findViolations(
          fake,
          `import { Invoice } from '../../../entities/Payments/Invoice';`,
        ),
      ).toEqual([]);
    });

    it('catches a forbidden import', () => {
      const v = findViolations(
        fake,
        `import { Payment } from '../../../entities/Payments/Payment';`,
      );
      expect(v.map((x) => x.rule)).toEqual(
        expect.arrayContaining(['forbidden import', 'forbidden identifier']),
      );
    });

    it('catches an injected treasury or Tap dependency and collected-revenue SQL', () => {
      expect(
        findViolations(
          fake,
          `import { recordRefundMovement } from '../../treasury/treasury-hooks';`,
        ).length,
      ).toBeGreaterThan(0);
      expect(
        findViolations(fake, `constructor(private tap: TapGatewayProvider) {}`)
          .length,
      ).toBeGreaterThan(0);
      expect(
        findViolations(fake, `const sql = NET_COLLECTED_SQL;`).length,
      ).toBeGreaterThan(0);
    });

    it('catches SQL that writes a payment, refund or treasury table', () => {
      for (const sql of [
        'INSERT INTO "payments" (id) VALUES ($1)',
        'UPDATE refunds SET amount = 1',
        'DELETE FROM treasury_movements WHERE id = $1',
        'SELECT * FROM transactions',
      ]) {
        expect({
          sql,
          violations: findViolations(fake, `await q.query(\`${sql}\`);`).length,
        }).toEqual({
          sql,
          violations: expect.any(Number),
        });
        expect(
          findViolations(fake, `await q.query(\`${sql}\`);`).length,
        ).toBeGreaterThan(0);
      }
    });

    it('does not flag the NPHIES own words: payment reconciliation, payment notice, nphies_payments', () => {
      const ok = `
        // The payer's payment advice. Never written to payments or treasury.
        export class NphiesPaymentReconciliation {}
        const s = 'INSERT INTO nphies_payment_reconciliations (id) VALUES ($1)';
        const r = 'FROM nphies_reconciliation_allocations a';
      `;
      expect(findViolations(fake, ok)).toEqual([]);
    });
  });
});
