import { Injectable } from '@nestjs/common';
import { DataSource, type EntityManager } from 'typeorm';

import { AppError, ErrorCode } from '../../common/errors';
import { fromCents, toCents } from '../../common/utils/money.util';
import type { BranchScope } from '../../core/branch-scope/branch-scope.service';
import { ActivityAuditService } from '../activity-log/activity-audit.service';
import { PERMISSION } from '../../rbac/rbac.constants';
import { assertApprovalAllowed } from '../finance-periods/approval-policy';
import { recordTransition } from '../finance-periods/finance-transitions';
import { scheduleFinanceCacheBust } from '../finance-periods/finance-cache-bust';
import { loadAccount, type TreasuryAccountRef } from './treasury-accounts';
import { recordTreasuryMovement } from './treasury-movements';
import { recordOpeningBalance } from './treasury-openings';
import { accountInScope } from './treasury-query.service';
import type {
  DecideAdjustmentDto,
  ProposeAdjustmentDto,
  QueryAdjustmentsDto,
} from './dto/treasury.dto';

const MIN_REASON = 3;

type AdjustmentRow = {
  id: string;
  accountId: string;
  amount: string;
  source: 'MANUAL' | 'CASH_CLOSE' | 'CLEARING_OPENING';
  status: 'PROPOSED' | 'APPROVED' | 'REJECTED';
  reason: string;
  proposed_by_user_id: string | null;
  decided_by_user_id: string | null;
  decided_at: Date | null;
  decision_reason: string | null;
  movementId: string | null;
  idempotency_key: string | null;
  created_at: Date;
  metadata: Record<string, unknown> | null;
  cashClosingId: string | null;
};

const COLUMNS = `ad."id", ad."accountId", ad."amount", ad."source", ad."status", ad."reason",
  ad."proposed_by_user_id", ad."decided_by_user_id", ad."decided_at", ad."decision_reason",
  ad."movementId", ad."idempotency_key", ad."created_at", ad."metadata", ad."cashClosingId"`;

const view = (r: AdjustmentRow, selfApproved = false) => ({
  id: r.id,
  accountId: r.accountId,
  amount: Number(r.amount),
  source: r.source,
  status: r.status,
  reason: r.reason,
  proposedByUserId: r.proposed_by_user_id,
  decidedByUserId: r.decided_by_user_id,
  decidedAt: r.decided_at ? r.decided_at.toISOString() : null,
  decisionReason: r.decision_reason,
  movementId: r.movementId,
  createdAt: r.created_at.toISOString(),
  selfApproved,
  cashClosingId: r.cashClosingId,
  metadata: r.source === 'CLEARING_OPENING' ? r.metadata : null,
});

/** Manual balance corrections with the approval policy (T055, OD-16). Only approval writes a movement. */
@Injectable()
export class TreasuryAdjustmentsService {
  constructor(
    private readonly dataSource: DataSource,
    private readonly activity: ActivityAuditService,
  ) {}

  async list(tenantId: string, scope: BranchScope, dto: QueryAdjustmentsDto) {
    const params: unknown[] = [tenantId, scope.branchIds];
    const where = [
      `ad."tenantId" = $1`,
      `($2::uuid[] IS NULL OR a."branchId" = ANY($2::uuid[]))`,
    ];
    if (dto.status) {
      params.push(dto.status);
      where.push(`ad."status" = $${params.length}`);
    }
    if (dto.accountId) {
      params.push(dto.accountId);
      where.push(`ad."accountId" = $${params.length}`);
    }
    const from = `FROM "treasury_adjustments" ad JOIN "treasury_accounts" a ON a."id" = ad."accountId"
       WHERE ${where.join(' AND ')}`;
    const [{ count }]: Array<{ count: string }> = await this.dataSource.query(
      `SELECT COUNT(*) AS count ${from}`,
      params,
    );
    const rows = (await this.dataSource.query(
      `SELECT ${COLUMNS}, a."name" AS account_name, a."currency" ${from}
        ORDER BY ad."created_at" DESC LIMIT ${Number(dto.limit)} OFFSET ${(dto.page - 1) * dto.limit}`,
      params,
    )) as Array<AdjustmentRow & { account_name: string; currency: string }>;
    // Which decided rows were self-approved: one statement over their transitions.
    const decidedIds = rows
      .filter((r) => r.status !== 'PROPOSED')
      .map((r) => r.id);
    const selfApproved = new Set<string>();
    if (decidedIds.length) {
      const flagged: Array<{ entity_id: string }> = await this.dataSource.query(
        `SELECT "entity_id" FROM "finance_state_transitions"
          WHERE "tenantId" = $1 AND "entity_type" = 'treasury_adjustment'
            AND "entity_id" = ANY($2::uuid[]) AND "self_approval" = true`,
        [tenantId, decidedIds],
      );
      flagged.forEach((f) => selfApproved.add(f.entity_id));
    }
    return {
      data: rows.map((r) => ({
        ...view(r, selfApproved.has(r.id)),
        accountName: r.account_name,
        currency: r.currency.trim(),
      })),
      total: Number(count),
      page: dto.page,
      limit: dto.limit,
    };
  }

  async propose(
    tenantId: string,
    dto: ProposeAdjustmentDto,
    ctx: { key: string; actorId: string | null; scope: BranchScope },
  ) {
    const reason = dto.reason.trim();
    if (reason.length < MIN_REASON)
      throw new AppError(ErrorCode.REASON_REQUIRED);
    const signedCents = toCents(dto.amount);
    if (signedCents === 0) {
      throw new AppError(ErrorCode.VALIDATION_ERROR, {
        message: 'An adjustment cannot be zero',
      });
    }
    const row = await this.dataSource.transaction(async (m) => {
      const account = await loadAccount(m, tenantId, dto.accountId, 'update');
      if (!accountInScope(ctx.scope, account.branchId)) {
        throw new AppError(ErrorCode.NOT_FOUND, {
          message: 'Account not found',
        });
      }
      if (account.kind === 'GATEWAY_CLEARING') {
        throw new AppError(ErrorCode.INVALID_STATE, {
          message: 'Gateway clearing takes no manual adjustment',
        });
      }
      if (account.archivedAt) {
        throw new AppError(ErrorCode.INVALID_STATE, {
          message: 'The account is archived',
        });
      }
      const [prior] = (await m.query(
        `SELECT ${COLUMNS} FROM "treasury_adjustments" ad
          WHERE ad."tenantId" = $1 AND ad."idempotency_key" = $2`,
        [tenantId, ctx.key],
      )) as AdjustmentRow[];
      if (prior) {
        if (
          prior.accountId !== account.id ||
          toCents(prior.amount) !== signedCents ||
          prior.reason !== reason
        ) {
          throw new AppError(ErrorCode.KEY_REUSED);
        }
        return { row: prior, replay: true, account };
      }
      const [created] = (await m.query(
        `INSERT INTO "treasury_adjustments"
           ("tenantId", "accountId", "amount", "source", "status", "reason", "proposed_by_user_id", "idempotency_key")
         VALUES ($1, $2, $3, 'MANUAL', 'PROPOSED', $4, $5, $6)
         RETURNING ${COLUMNS.replace(/ad\./g, '')}`,
        [
          tenantId,
          account.id,
          fromCents(signedCents),
          reason,
          ctx.actorId,
          ctx.key,
        ],
      )) as AdjustmentRow[];
      await recordTransition(m, tenantId, {
        entityType: 'treasury_adjustment',
        entityId: created.id,
        fromStatus: null,
        toStatus: 'PROPOSED',
        actorId: ctx.actorId,
        reason,
        metadata: { accountId: account.id, amount: fromCents(signedCents) },
      });
      return { row: created, replay: false, account };
    });
    if (!row.replay) {
      this.audit(
        'finance.treasury.adjustment.proposed',
        tenantId,
        ctx.actorId,
        row.row,
        row.account,
        false,
      );
    }
    return { ...view(row.row), replay: row.replay };
  }

  /** PROPOSED → APPROVED: the movement and the transition are written in ONE transaction. */
  async approve(
    tenantId: string,
    id: string,
    dto: DecideAdjustmentDto,
    ctx: { actorId: string | null; scope: BranchScope },
  ) {
    const outcome = await this.dataSource.transaction((m) =>
      this.approveWithin(m, tenantId, id, dto, ctx, false),
    );
    const fresh = await this.byId(tenantId, id);
    if (!outcome.replay) {
      this.audit(
        'finance.treasury.adjustment.approved',
        tenantId,
        ctx.actorId,
        fresh,
        outcome.account,
        outcome.selfApproved,
      );
    }
    return { ...view(fresh, outcome.selfApproved), replay: outcome.replay };
  }

  /**
   * The approval itself, inside the CALLER's transaction. The generic route calls
   * it with `cashClose = false`, which refuses a CASH_CLOSE adjustment (it is
   * decided through its close so the close's status moves with it); the cash-close
   * service calls it with `true` from its own transaction, where it already holds
   * the account and close locks.
   */
  async approveWithin(
    m: EntityManager,
    tenantId: string,
    id: string,
    dto: DecideAdjustmentDto,
    ctx: { actorId: string | null; scope: BranchScope },
    cashClose: boolean,
  ) {
    const { row, account } = await this.lockProposal(m, tenantId, id, ctx.scope);
    this.assertDecidableHere(row, cashClose);
    if (row.status === 'APPROVED')
      return { row, account, replay: true, selfApproved: false };
    if (row.status !== 'PROPOSED') {
      throw new AppError(ErrorCode.INVALID_STATE, {
        message: 'This adjustment was rejected',
      });
    }
    const decision = await assertApprovalAllowed(
      m,
      tenantId,
      ctx.actorId ?? '',
      row.proposed_by_user_id,
      PERMISSION.TREASURY_ADJUST_APPROVE,
    );
    const amountCents = toCents(row.amount);
    // A cash-close difference posts on the closed day it corrects (FR-039b).
    const closeDate =
      row.source === 'CASH_CLOSE' && row.cashClosingId
        ? await this.closeBusinessDate(m, tenantId, row.cashClosingId)
        : null;
    const movement =
      row.source === 'CLEARING_OPENING'
        ? await recordOpeningBalance(m, {
            account,
            amountCents: Math.abs(amountCents),
            actorId: ctx.actorId,
            allowClearing: true,
            reason: row.reason,
          })
        : await recordTreasuryMovement(m, {
            account,
            direction: amountCents > 0 ? 'IN' : 'OUT',
            amountCents: Math.abs(amountCents),
            currency: account.currency,
            category:
              row.source === 'CASH_CLOSE'
                ? 'CASH_CLOSE_DIFFERENCE'
                : 'ADJUSTMENT',
            sourceType: 'adjustment',
            sourceId: row.id,
            sourceKey: `adjustment:${row.id}`,
            createdByUserId: ctx.actorId,
            reason: row.reason,
            requireTracked: true,
            ...(closeDate
              ? { businessDate: closeDate, bypassCashDayRule: true }
              : {}),
          });
    await m.query(
      `UPDATE "treasury_adjustments"
          SET "status" = 'APPROVED', "decided_by_user_id" = $3, "decided_at" = now(),
              "decision_reason" = $4, "movementId" = $5
        WHERE "id" = $1 AND "tenantId" = $2`,
      [
        id,
        tenantId,
        ctx.actorId,
        dto.reason?.trim() || null,
        movement?.id ?? null,
      ],
    );
    await recordTransition(m, tenantId, {
      entityType: 'treasury_adjustment',
      entityId: id,
      fromStatus: 'PROPOSED',
      toStatus: 'APPROVED',
      actorId: ctx.actorId,
      selfApproval: decision.selfApproval,
      reason: dto.reason?.trim() || null,
      metadata: {
        movementId: movement?.id ?? null,
        amount: fromCents(amountCents),
      },
    });
    scheduleFinanceCacheBust(m, tenantId);
    return {
      row,
      account,
      replay: false,
      selfApproved: decision.selfApproval,
      movementId: movement?.id ?? null,
    };
  }

  /** PROPOSED → REJECTED: a reason is required and no movement is written. */
  async reject(
    tenantId: string,
    id: string,
    dto: DecideAdjustmentDto,
    ctx: { actorId: string | null; scope: BranchScope },
  ) {
    const outcome = await this.dataSource.transaction((m) =>
      this.rejectWithin(m, tenantId, id, dto, ctx, false),
    );
    const fresh = await this.byId(tenantId, id);
    if (!outcome.replay) {
      this.audit(
        'finance.treasury.adjustment.rejected',
        tenantId,
        ctx.actorId,
        fresh,
        outcome.account,
        false,
      );
    }
    return { ...view(fresh), replay: outcome.replay };
  }

  /** The rejection itself, inside the caller's transaction (see {@link approveWithin}). */
  async rejectWithin(
    m: EntityManager,
    tenantId: string,
    id: string,
    dto: DecideAdjustmentDto,
    ctx: { actorId: string | null; scope: BranchScope },
    cashClose: boolean,
  ) {
    const reason = dto.reason?.trim() ?? '';
    if (reason.length < MIN_REASON)
      throw new AppError(ErrorCode.REASON_REQUIRED);
    const { row, account } = await this.lockProposal(m, tenantId, id, ctx.scope);
    this.assertDecidableHere(row, cashClose);
    if (row.status === 'REJECTED') return { row, account, replay: true };
    if (row.status !== 'PROPOSED') {
      throw new AppError(ErrorCode.INVALID_STATE, {
        message: 'This adjustment was already approved',
      });
    }
    await m.query(
      `UPDATE "treasury_adjustments"
          SET "status" = 'REJECTED', "decided_by_user_id" = $3, "decided_at" = now(), "decision_reason" = $4
        WHERE "id" = $1 AND "tenantId" = $2`,
      [id, tenantId, ctx.actorId, reason],
    );
    await recordTransition(m, tenantId, {
      entityType: 'treasury_adjustment',
      entityId: id,
      fromStatus: 'PROPOSED',
      toStatus: 'REJECTED',
      actorId: ctx.actorId,
      reason,
      metadata: { amount: Number(row.amount) },
    });
    return { row, account, replay: false };
  }

  /** A CASH_CLOSE adjustment is decided through its close, never on its own. */
  private assertDecidableHere(row: AdjustmentRow, cashClose: boolean): void {
    if (row.source === 'CASH_CLOSE' && !cashClose) {
      throw new AppError(ErrorCode.INVALID_STATE, {
        message: 'A cash-close difference is decided through its cash close',
      });
    }
  }

  private async closeBusinessDate(
    m: EntityManager,
    tenantId: string,
    cashClosingId: string,
  ): Promise<string> {
    const [c] = (await m.query(
      `SELECT "business_date" FROM "cash_closings" WHERE "id" = $1 AND "tenantId" = $2`,
      [cashClosingId, tenantId],
    )) as Array<{ business_date: string | Date }>;
    if (!c) {
      throw new AppError(ErrorCode.NOT_FOUND, { message: 'Cash close not found' });
    }
    return typeof c.business_date === 'string'
      ? c.business_date.slice(0, 10)
      : `${c.business_date.getFullYear()}-${String(c.business_date.getMonth() + 1).padStart(2, '0')}-${String(c.business_date.getDate()).padStart(2, '0')}`;
  }

  private async lockProposal(
    m: EntityManager,
    tenantId: string,
    id: string,
    scope: BranchScope,
  ): Promise<{ row: AdjustmentRow; account: TreasuryAccountRef }> {
    const [row] = (await m.query(
      `SELECT ${COLUMNS} FROM "treasury_adjustments" ad
        WHERE ad."id" = $1 AND ad."tenantId" = $2 FOR UPDATE OF ad`,
      [id, tenantId],
    )) as AdjustmentRow[];
    if (!row)
      throw new AppError(ErrorCode.NOT_FOUND, {
        message: 'Adjustment not found',
      });
    const account = await loadAccount(m, tenantId, row.accountId);
    if (!accountInScope(scope, account.branchId)) {
      throw new AppError(ErrorCode.NOT_FOUND, {
        message: 'Adjustment not found',
      });
    }
    return { row, account };
  }

  private async byId(tenantId: string, id: string): Promise<AdjustmentRow> {
    const [row] = (await this.dataSource.query(
      `SELECT ${COLUMNS} FROM "treasury_adjustments" ad WHERE ad."id" = $1 AND ad."tenantId" = $2`,
      [id, tenantId],
    )) as AdjustmentRow[];
    return row;
  }

  private audit(
    action:
      | 'finance.treasury.adjustment.proposed'
      | 'finance.treasury.adjustment.approved'
      | 'finance.treasury.adjustment.rejected',
    tenantId: string,
    actorId: string | null,
    row: AdjustmentRow,
    account: TreasuryAccountRef,
    selfApproved: boolean,
  ): void {
    void this.activity.record({
      tenantId,
      actorUserId: actorId,
      branchId: account.branchId,
      action,
      entityType: 'treasury_adjustment',
      entityId: row.id,
      entityLabel: account.name,
      after: {
        status: row.status,
        amount: Number(row.amount),
        currency: account.currency,
        ...(selfApproved ? { selfApproved: true } : {}),
      },
    });
  }
}
