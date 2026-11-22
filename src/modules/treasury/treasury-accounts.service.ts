import { createHash } from 'crypto';

import { Injectable } from '@nestjs/common';
import { DataSource } from 'typeorm';

import { AppError, ErrorCode } from '../../common/errors';
import { fromCents, toCents } from '../../common/utils/money.util';
import {
  BranchScopeService,
  type BranchScope,
} from '../../core/branch-scope/branch-scope.service';
import { ActivityAuditService } from '../activity-log/activity-audit.service';
import { assertSupportedCurrency } from '../finance-periods/finance-currency';
import { scheduleFinanceCacheBust } from '../finance-periods/finance-cache-bust';
import { recordTransition } from '../finance-periods/finance-transitions';
import { loadAccount } from './treasury-accounts';
import { queryAccountBalances } from './treasury-balances.sql';
import {
  createClearingOpeningProposal,
  recordOpeningBalance,
} from './treasury-openings';
import { TreasuryQueryService, accountInScope } from './treasury-query.service';
import type {
  CreateTreasuryAccountDto,
  OpeningBalanceDto,
  UpdateTreasuryAccountDto,
} from './dto/treasury.dto';

const keyHashOf = (tenantId: string, key: string): string =>
  createHash('sha256').update(`${tenantId}:${key}`).digest('hex');

/** Bank-account management, opening balances and the clearing-opening recalculation (T053, T056, T057). */
@Injectable()
export class TreasuryAccountsService {
  constructor(
    private readonly dataSource: DataSource,
    private readonly query: TreasuryQueryService,
    private readonly branchScope: BranchScopeService,
    private readonly activity: ActivityAuditService,
  ) {}

  /** BANK accounts are created through here only (cash boxes and clearing are system accounts). */
  async create(
    tenantId: string,
    dto: CreateTreasuryAccountDto,
    scope: BranchScope,
  ) {
    const currency = assertSupportedCurrency(
      dto.currency ?? (await this.query.clinicCurrency(tenantId)),
    );
    if (dto.branchId && !this.branchScope.isAllowed(scope, dto.branchId)) {
      throw new AppError(ErrorCode.NOT_FOUND, { message: 'Branch not found' });
    }
    if (dto.branchId) {
      const [b] = await this.dataSource.query(
        `SELECT 1 FROM "branches" WHERE "id" = $1 AND "tenantId" = $2`,
        [dto.branchId, tenantId],
      );
      if (!b)
        throw new AppError(ErrorCode.NOT_FOUND, {
          message: 'Branch not found',
        });
    }
    const [row]: Array<{ id: string }> = await this.dataSource.query(
      `INSERT INTO "treasury_accounts"
         ("tenantId", "kind", "branchId", "currency", "name", "bank_name", "account_last4", "is_system")
       VALUES ($1, 'BANK', $2, $3, $4, $5, $6, false)
       RETURNING "id"`,
      [
        tenantId,
        dto.branchId ?? null,
        currency,
        dto.name.trim(),
        dto.bankName?.trim() || null,
        dto.accountLast4 ?? null,
      ],
    );
    return this.view(tenantId, row.id);
  }

  async update(tenantId: string, id: string, dto: UpdateTreasuryAccountDto) {
    const account = await loadAccount(this.dataSource.manager, tenantId, id);
    if (account.kind === 'GATEWAY_CLEARING') {
      throw new AppError(ErrorCode.INVALID_STATE, {
        message: 'The gateway clearing account cannot be edited',
      });
    }
    await this.dataSource.query(
      `UPDATE "treasury_accounts"
          SET "name" = COALESCE($3, "name"),
              "bank_name" = CASE WHEN "kind" = 'BANK' THEN COALESCE($4, "bank_name") ELSE "bank_name" END,
              "updated_at" = now()
        WHERE "id" = $1 AND "tenantId" = $2`,
      [id, tenantId, dto.name?.trim() ?? null, dto.bankName?.trim() ?? null],
    );
    return this.view(tenantId, id);
  }

  /** Archive only at a zero balance; system accounts stay. */
  async archive(tenantId: string, id: string) {
    await this.dataSource.transaction(async (m) => {
      const account = await loadAccount(m, tenantId, id, 'update');
      if (account.isSystem || account.kind !== 'BANK') {
        throw new AppError(ErrorCode.INVALID_STATE, {
          message: 'Only a bank account you created can be archived',
        });
      }
      if (account.archivedAt) return;
      const balances = await queryAccountBalances(
        m,
        tenantId,
        [id],
        '9999-12-31',
      );
      if (Math.round((balances.get(id) ?? 0) * 100) !== 0) {
        throw new AppError(ErrorCode.INVALID_STATE, {
          message: 'An account can only be archived at a zero balance',
        });
      }
      await m.query(
        `UPDATE "treasury_accounts" SET "archived_at" = now(), "updated_at" = now()
          WHERE "id" = $1 AND "tenantId" = $2`,
        [id, tenantId],
      );
      await m.query(
        `UPDATE "tenant_finance_settings" SET "default_bank_account_id" = NULL, "updated_at" = now()
          WHERE "tenantId" = $1 AND "default_bank_account_id" = $2`,
        [tenantId, id],
      );
      scheduleFinanceCacheBust(m, tenantId);
    });
    return this.view(tenantId, id);
  }

  /**
   * An account's opening balance, once (T056). The `Idempotency-Key` makes a retry
   * of the SAME request a replay (200); a second, different entry is
   * `OPENING_BALANCE_EXISTS`.
   */
  async setOpening(
    tenantId: string,
    dto: OpeningBalanceDto,
    ctx: { key: string; actorId: string | null; scope: BranchScope },
  ) {
    const hash = keyHashOf(tenantId, ctx.key);
    const outcome = await this.dataSource.transaction(async (m) => {
      const account = await loadAccount(m, tenantId, dto.accountId, 'update');
      if (!accountInScope(ctx.scope, account.branchId)) {
        throw new AppError(ErrorCode.NOT_FOUND, {
          message: 'Account not found',
        });
      }
      const [seen]: Array<{ metadata: { amount?: number } | null }> =
        await m.query(
          `SELECT "metadata" FROM "finance_state_transitions"
            WHERE "tenantId" = $1 AND "entity_type" = 'treasury_account' AND "entity_id" = $2
              AND "metadata"->>'keyHash' = $3 LIMIT 1`,
          [tenantId, account.id, hash],
        );
      if (seen) {
        if (toCents(seen.metadata?.amount ?? 0) !== toCents(dto.amount)) {
          throw new AppError(ErrorCode.KEY_REUSED);
        }
        return { replay: true as const, account };
      }
      const recorded = await recordOpeningBalance(m, {
        account,
        amountCents: toCents(dto.amount),
        actorId: ctx.actorId,
      });
      await recordTransition(m, tenantId, {
        entityType: 'treasury_account',
        entityId: account.id,
        fromStatus: null,
        toStatus: 'OPENING_SET',
        actorId: ctx.actorId,
        metadata: {
          keyHash: hash,
          amount: Number(dto.amount),
          movementId: recorded.id,
        },
      });
      return { replay: false as const, account, recorded };
    });
    if (!outcome.replay) {
      void this.activity.record({
        tenantId,
        actorUserId: ctx.actorId,
        branchId: outcome.account.branchId,
        action: 'finance.treasury.opening_balance',
        entityType: 'treasury_account',
        entityId: outcome.account.id,
        entityLabel: outcome.account.name,
        after: {
          amount: Number(dto.amount),
          currency: outcome.account.currency,
        },
      });
    }
    return {
      replay: outcome.replay,
      account: await this.view(tenantId, outcome.account.id),
    };
  }

  /**
   * Recalculates the clearing opening of a currency (OD-11). Only after the last
   * proposal was REJECTED and before any month is closed; the amount always comes
   * from the server's calculation.
   */
  async recalculateClearingOpening(
    tenantId: string,
    currencyRaw: string,
    // The Idempotency-Key is required by the route; a retry is made safe by STATE (only a REJECTED
    // proposal can be recalculated, and the partial unique index allows one active proposal), so the
    // key itself is not stored here.
    _ctx: { key: string; actorId: string | null },
  ) {
    const currency = assertSupportedCurrency(currencyRaw);
    return this.dataSource.transaction(async (m) => {
      const [{ closed }] = (await m.query(
        `SELECT COUNT(*)::int AS closed FROM "financial_periods"
          WHERE "tenantId" = $1 AND "status" = 'CLOSED'`,
        [tenantId],
      )) as Array<{ closed: number }>;
      if (closed > 0) {
        throw new AppError(ErrorCode.PERIOD_CLOSED, {
          message:
            'A month is closed: the clearing opening can no longer be recalculated',
        });
      }
      const [last] = (await m.query(
        `SELECT ad."status" FROM "treasury_adjustments" ad
           JOIN "treasury_accounts" a ON a."id" = ad."accountId"
          WHERE ad."tenantId" = $1 AND ad."source" = 'CLEARING_OPENING' AND a."currency" = $2
          ORDER BY ad."created_at" DESC LIMIT 1`,
        [tenantId, currency],
      )) as Array<{ status: string }>;
      if (!last || last.status !== 'REJECTED') {
        throw new AppError(ErrorCode.INVALID_STATE, {
          message:
            'A recalculation is only possible after the proposal was rejected',
        });
      }
      const proposal = await createClearingOpeningProposal(
        m,
        tenantId,
        currency,
      );
      if (!proposal) {
        throw new AppError(ErrorCode.INVALID_STATE, {
          message: 'There is nothing to open for this currency',
        });
      }
      return {
        adjustmentId: proposal.adjustmentId,
        accountId: proposal.accountId,
        amount: fromCents(proposal.amountCents),
        replay: !proposal.created,
      };
    });
  }

  private async view(tenantId: string, id: string) {
    const [a]: Array<Record<string, any>> = await this.dataSource.query(
      `SELECT a."id", a."kind", a."name", a."branchId", a."currency", a."bank_name", a."account_last4",
              a."is_system", a."archived_at"
         FROM "treasury_accounts" a WHERE a."id" = $1 AND a."tenantId" = $2`,
      [id, tenantId],
    );
    if (!a)
      throw new AppError(ErrorCode.NOT_FOUND, { message: 'Account not found' });
    return {
      id: a.id,
      kind: a.kind,
      name: a.name,
      branchId: a.branchId,
      currency: String(a.currency).trim(),
      bankName: a.bank_name,
      accountLast4: a.account_last4,
      isSystem: a.is_system,
      archivedAt: a.archived_at ? (a.archived_at as Date).toISOString() : null,
    };
  }
}
