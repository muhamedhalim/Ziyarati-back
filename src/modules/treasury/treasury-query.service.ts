import { Injectable } from '@nestjs/common';
import { DataSource } from 'typeorm';

import { AppError, ErrorCode } from '../../common/errors';
import { fromCents } from '../../common/utils/money.util';
import {
  BranchScopeService,
  type BranchScope,
} from '../../core/branch-scope/branch-scope.service';
import { PERMISSION } from '../../rbac/rbac.constants';
import type { AuthenticatedUser } from '../auth/interfaces/authenticated-user.interface';
import { resolveCashCloseScope } from './cash-close-scope';
import { todayInZone } from '../analytics/analytics.constants';
import { queryReportingTimezone } from '../analytics/reporting-timezone.sql';
import { isSupportedFinanceCurrency } from '../finance-periods/finance-currency';
import { readFinanceSettings } from '../finance-periods/finance-settings';
import { queryAccountBalances } from './treasury-balances.sql';
import { proposeClearingOpening } from './treasury-openings';
import type {
  QueryClearingOpeningsDto,
  QueryTreasuryAccountsDto,
  QueryTreasuryMovementsDto,
} from './dto/treasury.dto';

export interface TreasuryAccountView {
  id: string;
  kind: string;
  name: string;
  branchId: string | null;
  branchName: string | null;
  currency: string;
  bankName: string | null;
  accountLast4: string | null;
  isSystem: boolean;
  archivedAt: string | null;
  balance: number;
}

/** True when `scope` lets the caller see an account of `branchId` (clinic-level accounts need a tenant-wide caller). */
export function accountInScope(
  scope: BranchScope,
  branchId: string | null,
): boolean {
  if (scope.branchIds === null) return true;
  return branchId !== null && scope.branchIds.includes(branchId);
}

@Injectable()
export class TreasuryQueryService {
  constructor(
    private readonly dataSource: DataSource,
    private readonly branchScope: BranchScopeService,
  ) {}

  /** The clinic's currency setting (accounts are created in it). */
  async clinicCurrency(tenantId: string): Promise<string> {
    const [row]: Array<{ currency: string | null }> =
      await this.dataSource.query(
        `SELECT "currency" FROM "tenant_settings" WHERE "tenant_id" = $1`,
        [tenantId],
      );
    return (row?.currency ?? 'SAR').trim().toUpperCase();
  }

  /**
   * Accounts the caller may see, with balances as of a clinic-local day. A cash
   * box exists for every visible branch (created here when missing). Balances
   * come from ONE grouped statement for all accounts.
   */
  async accounts(
    tenantId: string,
    user: AuthenticatedUser,
    dto: QueryTreasuryAccountsDto,
  ) {
    // A cash-close submitter without `treasury.read` sees only the cash boxes of
    // their own branches (contracts/api.md §4).
    const canReadTreasury = user.permissions.includes(PERMISSION.TREASURY_READ);
    const scope = canReadTreasury
      ? await this.branchScope.resolve(tenantId, user)
      : await resolveCashCloseScope(this.branchScope, tenantId, user);
    const [tz, currency, settings] = await Promise.all([
      queryReportingTimezone(this.dataSource, tenantId),
      this.clinicCurrency(tenantId),
      readFinanceSettings(this.dataSource.manager, tenantId),
    ]);
    const asOf = dto.asOf ?? todayInZone(tz);

    if (
      settings.treasuryTrackingStartedAt &&
      isSupportedFinanceCurrency(currency)
    ) {
      await this.dataSource.query(
        `INSERT INTO "treasury_accounts" ("tenantId", "kind", "branchId", "currency", "name", "is_system")
         SELECT $1, 'CASH_BOX', b."id", $2, 'Cash box - ' || b."name", true
           FROM "branches" b
          WHERE b."tenantId" = $1 AND b."is_active" = true AND b."deleted_at" IS NULL
            AND ($3::uuid[] IS NULL OR b."id" = ANY($3::uuid[]))
         ON CONFLICT ("tenantId", "branchId", "currency") WHERE "kind" = 'CASH_BOX' DO NOTHING`,
        [tenantId, currency, scope.branchIds],
      );
    }

    const rows: Array<{
      id: string;
      kind: string;
      name: string;
      branchId: string | null;
      branch_name: string | null;
      currency: string;
      bank_name: string | null;
      account_last4: string | null;
      is_system: boolean;
      archived_at: Date | null;
    }> = await this.dataSource.query(
      `SELECT a."id", a."kind", a."name", a."branchId", b."name" AS branch_name, a."currency",
              a."bank_name", a."account_last4", a."is_system", a."archived_at"
         FROM "treasury_accounts" a
         LEFT JOIN "branches" b ON b."id" = a."branchId"
        WHERE a."tenantId" = $1
          AND ($2::uuid[] IS NULL OR a."branchId" = ANY($2::uuid[]))
          AND ($3::boolean OR a."kind" = 'CASH_BOX')
        ORDER BY CASE a."kind" WHEN 'CASH_BOX' THEN 0 WHEN 'BANK' THEN 1 ELSE 2 END, a."name"`,
      [tenantId, scope.branchIds, canReadTreasury],
    );
    const balances = await queryAccountBalances(
      this.dataSource,
      tenantId,
      rows.map((r) => r.id),
      asOf,
    );
    const data: TreasuryAccountView[] = rows.map((r) => ({
      id: r.id,
      kind: r.kind,
      name: r.name,
      branchId: r.branchId,
      branchName: r.branch_name,
      currency: r.currency.trim(),
      bankName: r.bank_name,
      accountLast4: r.account_last4,
      isSystem: r.is_system,
      archivedAt: r.archived_at ? r.archived_at.toISOString() : null,
      balance: Math.round((balances.get(r.id) ?? 0) * 100) / 100,
    }));
    return {
      asOf,
      timezone: tz,
      currency,
      trackingStartedAt: settings.treasuryTrackingStartedAt
        ? settings.treasuryTrackingStartedAt.toISOString()
        : null,
      notTracked: settings.treasuryTrackingStartedAt === null,
      data,
    };
  }

  /** One visible account (404 when it is another clinic's or out of the caller's branch scope). */
  async accountFor(
    tenantId: string,
    user: AuthenticatedUser,
    accountId: string,
  ) {
    const scope = await this.branchScope.resolve(tenantId, user);
    const [row]: Array<{
      id: string;
      kind: string;
      branchId: string | null;
      currency: string;
      name: string;
    }> = await this.dataSource.query(
      `SELECT "id", "kind", "branchId", "currency", "name" FROM "treasury_accounts"
        WHERE "tenantId" = $1 AND "id" = $2`,
      [tenantId, accountId],
    );
    if (!row || !accountInScope(scope, row.branchId)) {
      throw new AppError(ErrorCode.NOT_FOUND, { message: 'Account not found' });
    }
    return { ...row, currency: row.currency.trim() };
  }

  async movements(
    tenantId: string,
    user: AuthenticatedUser,
    accountId: string,
    dto: QueryTreasuryMovementsDto,
  ) {
    await this.accountFor(tenantId, user, accountId);
    const params: unknown[] = [tenantId, accountId];
    const where = [`mv."tenantId" = $1`, `mv."accountId" = $2`];
    const add = (sql: string, v: unknown) => {
      params.push(v);
      where.push(sql.replace('?', `$${params.length}`));
    };
    if (dto.from) add(`mv."business_date" >= ?::date`, dto.from);
    if (dto.to) add(`mv."business_date" <= ?::date`, dto.to);
    if (dto.category) add(`mv."category" = ?`, dto.category);
    if (dto.matched === 'true')
      where.push(`mt."movementId" IS NOT NULL AND mt."unmatched_at" IS NULL`);
    if (dto.matched === 'false')
      where.push(`(mt."movementId" IS NULL OR mt."unmatched_at" IS NOT NULL)`);
    const from = `FROM "treasury_movements" mv
      LEFT JOIN "treasury_movement_matches" mt ON mt."movementId" = mv."id"
      WHERE ${where.join(' AND ')}`;
    const [{ count }]: Array<{ count: string }> = await this.dataSource.query(
      `SELECT COUNT(*) AS count ${from}`,
      params,
    );
    const rows: Array<Record<string, any>> = await this.dataSource.query(
      `SELECT mv."id", mv."direction", mv."amount", mv."currency", mv."category", mv."payment_method",
              mv."occurred_at", mv."business_date", mv."original_business_date", mv."source_type",
              mv."source_id", mv."reason", mv."transfer_group_id",
              (mt."movementId" IS NOT NULL AND mt."unmatched_at" IS NULL) AS matched,
              CASE WHEN mt."unmatched_at" IS NULL THEN mt."statement_ref" END AS statement_ref
         ${from}
        ORDER BY mv."business_date" DESC, mv."created_at" DESC, mv."id"
        LIMIT ${Number(dto.limit)} OFFSET ${(dto.page - 1) * dto.limit}`,
      params,
    );
    const ymd = (d: Date | string | null): string | null =>
      d === null
        ? null
        : typeof d === 'string'
          ? d.slice(0, 10)
          : `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    return {
      data: rows.map((r) => ({
        id: r.id,
        direction: r.direction,
        amount: Number(r.amount),
        currency: String(r.currency).trim(),
        category: r.category,
        paymentMethod: r.payment_method,
        occurredAt: (r.occurred_at as Date).toISOString(),
        businessDate: ymd(r.business_date),
        originalBusinessDate: ymd(r.original_business_date),
        sourceType: r.source_type,
        sourceId: r.source_id,
        reason: r.reason,
        transferGroupId: r.transfer_group_id,
        matched: !!r.matched,
        statementRef: r.statement_ref ?? null,
      })),
      total: Number(count),
      page: dto.page,
      limit: dto.limit,
    };
  }

  /**
   * The system-calculated clearing opening per currency (OD-11): the proposal
   * row if one exists, else the figure it WOULD be, with the payments behind it.
   * Clinic-wide callers only: clearing is not a branch's money.
   */
  async clearingOpenings(
    tenantId: string,
    user: AuthenticatedUser,
    dto: QueryClearingOpeningsDto,
  ) {
    const scope = await this.branchScope.resolve(tenantId, user);
    if (scope.branchIds !== null) return { data: [] };
    const currencies = dto.currency
      ? [dto.currency.toUpperCase()]
      : await this.clearingCurrencies(tenantId);
    const data: Array<Record<string, unknown>> = [];
    for (const currency of currencies) {
      const [adj]: Array<Record<string, any>> = await this.dataSource.query(
        `SELECT ad."id", ad."accountId", ad."amount", ad."status", ad."metadata", ad."reason",
                ad."decided_at", ad."decision_reason", ad."created_at"
           FROM "treasury_adjustments" ad
           JOIN "treasury_accounts" a ON a."id" = ad."accountId"
          WHERE ad."tenantId" = $1 AND ad."source" = 'CLEARING_OPENING' AND a."currency" = $2
          ORDER BY ad."created_at" DESC LIMIT 1`,
        [tenantId, currency],
      );
      const calc =
        adj && adj.status !== 'REJECTED'
          ? null
          : await proposeClearingOpening(
              this.dataSource.manager,
              tenantId,
              currency,
            );
      data.push({
        currency,
        pending: adj?.status === 'PROPOSED',
        adjustment: adj
          ? {
              id: adj.id,
              accountId: adj.accountId,
              amount: Number(adj.amount),
              status: adj.status,
              includedPaymentCount: adj.metadata?.includedPaymentCount ?? 0,
              includedPaymentIds: adj.metadata?.includedPaymentIds ?? [],
              capturedAmount: adj.metadata?.capturedAmount ?? 0,
              paidOutAmount: adj.metadata?.paidOutAmount ?? 0,
              refundedAmount: adj.metadata?.refundedAmount ?? 0,
              decisionReason: adj.decision_reason,
              createdAt: (adj.created_at as Date).toISOString(),
            }
          : null,
        calculated: calc
          ? {
              amount: fromCents(calc.amountCents),
              includedPaymentCount: calc.includedPaymentIds.length,
              capturedAmount: fromCents(calc.capturedCents),
              paidOutAmount: fromCents(calc.paidOutCents),
              refundedAmount: fromCents(calc.refundedCents),
            }
          : null,
      });
    }
    return { data };
  }

  private async clearingCurrencies(tenantId: string): Promise<string[]> {
    const rows: Array<{ currency: string }> = await this.dataSource.query(
      `SELECT DISTINCT "currency" FROM (
         SELECT "currency" FROM "treasury_accounts" WHERE "tenantId" = $1 AND "kind" = 'GATEWAY_CLEARING'
         UNION
         SELECT p."currency" FROM "payments" p
          WHERE p."tenantId" = $1 AND p."gateway" <> 'counter' AND p."purpose" IN ('BOOKING','MANUAL')
            AND p."deleted_at" IS NULL AND p."paid_at" IS NOT NULL
       ) c`,
      [tenantId],
    );
    const found = rows.map((r) => r.currency.trim().toUpperCase());
    return found.filter(isSupportedFinanceCurrency);
  }
}
