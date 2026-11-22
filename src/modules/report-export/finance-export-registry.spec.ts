import { PERMISSION } from '../../rbac/rbac.constants';
import { FinancialAnalyticsService } from '../analytics/financial-analytics.service';
import { ExpenseQueryService } from '../expenses/expense-query.service';
import { CompensationLedgerService } from '../staff/compensation/compensation-ledger.service';
import { TreasuryQueryService } from '../treasury/treasury-query.service';
import {
  EXPORT_REGISTRY,
  FINANCE_EXPORT_KEYS,
  FINANCE_EXPORT_REGISTRY,
  isFinanceExportKey,
} from './export-registry';

/**
 * T118 (spec 018, US6). The five finance keys are registered by IDENTITY of the
 * existing source methods (never a recomputation) and each carries its own
 * permission on top of `reports.export`.
 */
describe('finance export registry (T118)', () => {
  it('registers exactly the five contract keys', () => {
    expect([...FINANCE_EXPORT_KEYS].sort()).toEqual(
      [
        'compensation-statement',
        'expense-register',
        'finance-summary',
        'receivables-aging',
        'treasury-movements',
      ].sort(),
    );
  });

  it('every key reuses the literal existing service method', () => {
    const r = FINANCE_EXPORT_REGISTRY;
    expect(r['finance-summary'].sources).toEqual([
      FinancialAnalyticsService.prototype.summary,
      FinancialAnalyticsService.prototype.breakdown,
    ]);
    expect(r['expense-register'].sources[0]).toBe(ExpenseQueryService.prototype.list);
    expect(r['compensation-statement'].sources[0]).toBe(
      CompensationLedgerService.prototype.statement,
    );
    expect(r['treasury-movements'].sources[0]).toBe(TreasuryQueryService.prototype.movements);
    expect(r['receivables-aging'].sources[0]).toBe(FinancialAnalyticsService.prototype.receivables);
  });

  it('each entry names its own permission, distinct from reports.export', () => {
    expect(FINANCE_EXPORT_REGISTRY['finance-summary'].permission).toBe(PERMISSION.FINANCE_ANALYTICS_READ);
    expect(FINANCE_EXPORT_REGISTRY['expense-register'].permission).toBe(PERMISSION.EXPENSES_READ);
    expect(FINANCE_EXPORT_REGISTRY['compensation-statement'].permission).toBe(PERMISSION.COMPENSATION_READ);
    expect(FINANCE_EXPORT_REGISTRY['treasury-movements'].permission).toBe(PERMISSION.TREASURY_READ);
    expect(FINANCE_EXPORT_REGISTRY['receivables-aging'].permission).toBe(PERMISSION.INVOICES_READ);
    for (const key of FINANCE_EXPORT_KEYS) {
      expect(FINANCE_EXPORT_REGISTRY[key].permission).not.toBe(PERMISSION.REPORTS_EXPORT);
    }
  });

  it('does not leak into the background-job registry, and unknown keys are rejected', () => {
    for (const key of FINANCE_EXPORT_KEYS) {
      expect(Object.keys(EXPORT_REGISTRY)).not.toContain(key);
      expect(isFinanceExportKey(key)).toBe(true);
    }
    expect(isFinanceExportKey('drop table expenses')).toBe(false);
  });

  it('no existing export column is headed by the bare word "Revenue" (FR-051, US6 AC2)', () => {
    for (const entry of Object.values(EXPORT_REGISTRY)) {
      for (const c of entry.columns) {
        expect(c.header.trim().toLowerCase()).not.toBe('revenue');
      }
    }
  });
});
