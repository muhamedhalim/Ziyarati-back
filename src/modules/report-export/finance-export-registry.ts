import { IsUUID } from 'class-validator';
import { ApiProperty } from '@nestjs/swagger';

import { PERMISSION } from '../../rbac/rbac.constants';
import { FinancialAnalyticsService } from '../analytics/financial-analytics.service';
import {
  QueryFinanceReceivablesDto,
  QueryFinanceSummaryDto,
} from '../analytics/dto/financial-analytics-query.dto';
import { ExpenseQueryService } from '../expenses/expense-query.service';
import { QueryExpensesDto } from '../expenses/dto/expenses.dto';
import { CompensationLedgerService } from '../staff/compensation/compensation-ledger.service';
import { QueryStatementDto } from '../staff/compensation/dto/compensation.dto';
import { TreasuryQueryService } from '../treasury/treasury-query.service';
import { QueryTreasuryMovementsDto } from '../treasury/dto/treasury.dto';

/**
 * The five finance export keys (spec 018, T118, contracts/api.md §7).
 *
 * Unlike {@link EXPORT_REGISTRY} (single-sheet tables that may run as a
 * background job), a finance export is always built IN THE REQUEST for the
 * calling user: every source method below re-resolves that user's branch scope
 * and permissions, so a branch manager's file holds only their own branch and
 * no stale, frozen identity can widen it. Each entry names the EXISTING method
 * that already powers the on-screen figure — asserted by identity in
 * `finance-export-registry.spec.ts`, never recomputed here.
 *
 * `permission` is checked IN ADDITION to `reports.export` (a per-entry
 * permission): holding `reports.export` alone exports no finance data.
 */
export type FinanceExportKey =
  | 'finance-summary'
  | 'expense-register'
  | 'compensation-statement'
  | 'treasury-movements'
  | 'receivables-aging';

/** Filters of `compensation-statement`: the statement's own range plus the doctor. */
export class ExportCompensationStatementFilters extends QueryStatementDto {
  @ApiProperty({ format: 'uuid', description: 'The staff member the statement is for.' })
  @IsUUID()
  staffId!: string;
}

/** Filters of `treasury-movements`: the screen's movement filters plus the account. */
export class ExportTreasuryMovementsFilters extends QueryTreasuryMovementsDto {
  @ApiProperty({ format: 'uuid', description: 'The treasury account whose movements are exported.' })
  @IsUUID()
  accountId!: string;
}

export interface FinanceExportEntry {
  key: FinanceExportKey;
  label: string;
  formats: readonly ['XLSX'];
  /** Held in addition to `reports.export`. */
  permission: string;
  /** The existing DTO class that validates this report's on-screen filters. */
  argsDto: new () => object;
  /** The literal prototype methods of the existing services this export reads (identity-asserted). */
  sources: readonly ((...args: any[]) => unknown)[];
}

export const FINANCE_EXPORT_REGISTRY: Readonly<
  Record<FinanceExportKey, FinanceExportEntry>
> = {
  'finance-summary': {
    key: 'finance-summary',
    label: 'Financial Summary',
    formats: ['XLSX'],
    permission: PERMISSION.FINANCE_ANALYTICS_READ,
    argsDto: QueryFinanceSummaryDto,
    sources: [
      FinancialAnalyticsService.prototype.summary,
      FinancialAnalyticsService.prototype.breakdown,
    ],
  },
  'expense-register': {
    key: 'expense-register',
    label: 'Expense Register',
    formats: ['XLSX'],
    permission: PERMISSION.EXPENSES_READ,
    argsDto: QueryExpensesDto,
    sources: [ExpenseQueryService.prototype.list],
  },
  'compensation-statement': {
    key: 'compensation-statement',
    label: 'Doctor Compensation Statement',
    formats: ['XLSX'],
    permission: PERMISSION.COMPENSATION_READ,
    argsDto: ExportCompensationStatementFilters,
    sources: [CompensationLedgerService.prototype.statement],
  },
  'treasury-movements': {
    key: 'treasury-movements',
    label: 'Treasury Movements',
    formats: ['XLSX'],
    permission: PERMISSION.TREASURY_READ,
    argsDto: ExportTreasuryMovementsFilters,
    sources: [TreasuryQueryService.prototype.movements],
  },
  'receivables-aging': {
    key: 'receivables-aging',
    label: 'Receivables Aging',
    formats: ['XLSX'],
    // The aging authority is `receivablesAsOf`; `FinancialAnalyticsService.receivables` is the
    // branch-scoped wrapper both the Financial tab and this export call.
    permission: PERMISSION.INVOICES_READ,
    argsDto: QueryFinanceReceivablesDto,
    sources: [FinancialAnalyticsService.prototype.receivables],
  },
};

export const FINANCE_EXPORT_KEYS = Object.keys(
  FINANCE_EXPORT_REGISTRY,
) as FinanceExportKey[];

export function isFinanceExportKey(key: string): key is FinanceExportKey {
  return Object.prototype.hasOwnProperty.call(FINANCE_EXPORT_REGISTRY, key);
}
