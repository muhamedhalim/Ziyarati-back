import { Injectable } from '@nestjs/common';
import { DataSource, type EntityManager } from 'typeorm';

import { AppError, ErrorCode } from '../../../common/errors';
import { fromCents, toCents } from '../../../common/utils/money.util';
import { PERMISSION } from '../../../rbac/rbac.constants';
import { ActivityAuditService } from '../../activity-log/activity-audit.service';
import { SELF_APPROVED_KEY } from '../../activity-log/finance-activity-actions';
import { assertApprovalAllowed } from '../../finance-periods/approval-policy';
import { scheduleFinanceCacheBust } from '../../finance-periods/finance-cache-bust';
import { readFinanceSettings } from '../../finance-periods/finance-settings';
import { recordTransition } from '../../finance-periods/finance-transitions';
import { resolveChosenAccount } from '../../treasury/treasury-hooks';
import { loadAccount } from '../../treasury/treasury-accounts';
import { recordTreasuryMovement } from '../../treasury/treasury-movements';
import { lockDoctorLedger, loadStaff, pendingCents } from './compensation-core';
import type {
  DecidePayoutDto,
  QueryPayoutsDto,
  RequestPayoutDto,
} from './dto/compensation.dto';

const MIN_REASON = 3;

/** TypeORM returns `[rows, count]` for UPDATE … RETURNING and `rows` for INSERT / SELECT. */
const firstRow = <T>(result: unknown): T => {
  const rows = (
    Array.isArray((result as unknown[])[0]) ? (result as unknown[])[0] : result
  ) as T[];
  return rows[0];
};

type PayoutRow = {
  id: string;
  staffId: string;
  amount: string;
  currency: string;
  is_advance: boolean;
  status: 'REQUESTED' | 'EXECUTED' | 'REJECTED';
  treasuryAccountId: string;
  treasuryMovementId: string | null;
  note: string | null;
  requested_by_user_id: string | null;
  executed_by_user_id: string | null;
  executed_at: Date | null;
  decision_reason: string | null;
  idempotency_key: string;
  created_at: Date;
};

const COLUMNS = `p."id", p."staffId", p."amount", p."currency", p."is_advance", p."status",
  p."treasuryAccountId", p."treasuryMovementId", p."note", p."requested_by_user_id",
  p."executed_by_user_id", p."executed_at", p."decision_reason", p."idempotency_key", p."created_at"`;

const view = (r: PayoutRow, selfApproved = false) => ({
  id: r.id,
  staffId: r.staffId,
  amount: Number(r.amount),
  currency: r.currency.trim(),
  isAdvance: r.is_advance,
  status: r.status,
  treasuryAccountId: r.treasuryAccountId,
  treasuryMovementId: r.treasuryMovementId,
  note: r.note,
  requestedByUserId: r.requested_by_user_id,
  executedByUserId: r.executed_by_user_id,
  executedAt: r.executed_at ? r.executed_at.toISOString() : null,
  decisionReason: r.decision_reason,
  createdAt: r.created_at.toISOString(),
  selfApproved,
});

/**
 * Doctor payouts (spec 018, T099, FR-024/027): REQUESTED → EXECUTED | REJECTED.
 * The Manager prepares a request; only the Owner executes or rejects it. A
 * request reserves nothing: the pending-balance check happens at execution,
 * under the per-doctor advisory lock, in the SAME transaction that writes the
 * treasury OUT movement and the transition — so two concurrent executions can
 * never pay more than is pending (S6.5).
 */
@Injectable()
export class CompensationPayoutsService {
  constructor(
    private readonly dataSource: DataSource,
    private readonly activity: ActivityAuditService,
  ) {}

  async list(tenantId: string, dto: QueryPayoutsDto) {
    const params: unknown[] = [
      tenantId,
      dto.staffId ?? null,
      dto.status ?? null,
    ];
    const from = `FROM "compensation_payouts" p
       JOIN "staff_profiles" sp ON sp."id" = p."staffId"
       LEFT JOIN "users" u ON u."id" = sp."user_id"
      WHERE p."tenantId" = $1 AND ($2::uuid IS NULL OR p."staffId" = $2::uuid)
        AND ($3::text IS NULL OR p."status" = $3::text)`;
    const [{ count }] = (await this.dataSource.query(
      `SELECT COUNT(*) AS count ${from}`,
      params,
    )) as Array<{ count: string }>;
    const rows = (await this.dataSource.query(
      `SELECT ${COLUMNS}, u."full_name" AS staff_name, a."name" AS account_name ${from.replace(
        'WHERE',
        'JOIN "treasury_accounts" a ON a."id" = p."treasuryAccountId" WHERE',
      )}
        ORDER BY p."created_at" DESC, p."id" DESC
        LIMIT ${Number(dto.limit)} OFFSET ${(dto.page - 1) * dto.limit}`,
      params,
    )) as Array<
      PayoutRow & { staff_name: string | null; account_name: string }
    >;
    // Which executed payouts were self-approved: one statement over their transitions.
    const executed = rows
      .filter((r) => r.status === 'EXECUTED')
      .map((r) => r.id);
    const flagged = new Set<string>();
    if (executed.length) {
      const f = (await this.dataSource.query(
        `SELECT "entity_id" FROM "finance_state_transitions"
          WHERE "tenantId" = $1 AND "entity_type" = 'compensation_payout'
            AND "entity_id" = ANY($2::uuid[]) AND "self_approval" = true`,
        [tenantId, executed],
      )) as Array<{ entity_id: string }>;
      f.forEach((x) => flagged.add(x.entity_id));
    }
    return {
      data: rows.map((r) => ({
        ...view(r, flagged.has(r.id)),
        staffName: r.staff_name,
        accountName: r.account_name,
      })),
      total: Number(count),
      page: dto.page,
      limit: dto.limit,
    };
  }

  async request(
    tenantId: string,
    dto: RequestPayoutDto,
    ctx: { key: string; actorId: string | null },
  ) {
    const cents = toCents(dto.amount);
    const note = dto.note?.trim() || null;
    const isAdvance = dto.isAdvance === true;
    if (isAdvance && (note?.length ?? 0) < MIN_REASON) {
      // FR-024: an advance needs a reason.
      throw new AppError(ErrorCode.REASON_REQUIRED, {
        publicContext: { field: 'note' },
      });
    }

    const out = await this.dataSource.transaction(async (m) => {
      const staff = await loadStaff(m, tenantId, dto.staffId);
      const [prior] = (await m.query(
        `SELECT ${COLUMNS} FROM "compensation_payouts" p
          WHERE p."tenantId" = $1 AND p."idempotency_key" = $2`,
        [tenantId, ctx.key],
      )) as PayoutRow[];
      if (prior) {
        if (
          prior.staffId !== dto.staffId ||
          toCents(prior.amount) !== cents ||
          prior.treasuryAccountId !== dto.treasuryAccountId ||
          prior.is_advance !== isAdvance
        ) {
          throw new AppError(ErrorCode.KEY_REUSED);
        }
        return { row: prior, replay: true, staffName: staff.name };
      }
      const settings = await readFinanceSettings(m, tenantId);
      if (!settings.compensationTrackingStartedAt) {
        throw new AppError(ErrorCode.INVALID_STATE, {
          message: 'Compensation tracking has not started for this clinic',
        });
      }
      // The payout leaves a cash box or a bank account of this clinic (never gateway clearing).
      const account = await loadAccount(m, tenantId, dto.treasuryAccountId);
      await resolveChosenAccount(m, tenantId, account.id, account.currency, [
        'CASH_BOX',
        'BANK',
      ]);
      const [row] = (await m.query(
        `INSERT INTO "compensation_payouts"
           ("tenantId", "staffId", "amount", "currency", "is_advance", "status",
            "treasuryAccountId", "note", "requested_by_user_id", "idempotency_key")
         VALUES ($1, $2, $3, $4, $5, 'REQUESTED', $6, $7, $8, $9)
         RETURNING ${COLUMNS.replace(/p\./g, '')}`,
        [
          tenantId,
          dto.staffId,
          fromCents(cents),
          account.currency,
          isAdvance,
          account.id,
          note,
          ctx.actorId,
          ctx.key,
        ],
      )) as PayoutRow[];
      await recordTransition(m, tenantId, {
        entityType: 'compensation_payout',
        entityId: row.id,
        fromStatus: null,
        toStatus: 'REQUESTED',
        actorId: ctx.actorId,
        reason: note,
        metadata: {
          staffId: dto.staffId,
          amount: fromCents(cents),
          isAdvance,
          accountId: account.id,
        },
      });
      scheduleFinanceCacheBust(m, tenantId);
      return { row, replay: false, staffName: staff.name };
    });

    if (!out.replay) {
      this.audit(
        'finance.compensation.payout.requested',
        tenantId,
        ctx.actorId,
        out.row,
        out.staffName,
        false,
      );
    }
    return { ...view(out.row), replay: out.replay };
  }

  /** REQUESTED → EXECUTED: pending check, treasury OUT and transition in ONE transaction. */
  async execute(
    tenantId: string,
    id: string,
    _dto: DecidePayoutDto,
    ctx: { actorId: string | null },
  ) {
    const out = await this.dataSource.transaction(async (m) => {
      const row = await this.lock(m, tenantId, id);
      const staff = await loadStaff(m, tenantId, row.staffId);
      if (row.status === 'EXECUTED') {
        return {
          row,
          replay: true,
          selfApproved: false,
          staffName: staff.name,
        };
      }
      if (row.status !== 'REQUESTED') {
        throw new AppError(ErrorCode.INVALID_STATE, {
          message: 'This payout request was rejected',
        });
      }
      // Serialise every execution, adjustment and opening of this doctor.
      await lockDoctorLedger(m, tenantId, row.staffId);

      const decision = await assertApprovalAllowed(
        m,
        tenantId,
        ctx.actorId ?? '',
        row.requested_by_user_id,
        PERMISSION.COMPENSATION_PAYOUT_EXECUTE,
      );
      const amountCents = toCents(row.amount);
      const currency = row.currency.trim();
      if (!row.is_advance) {
        const pending = await pendingCents(m, tenantId, row.staffId, currency);
        if (amountCents > pending) {
          throw new AppError(ErrorCode.INSUFFICIENT_BALANCE, {
            publicContext: {
              pending: fromCents(Math.max(pending, 0)),
              requested: fromCents(amountCents),
            },
          });
        }
      }
      const account = await loadAccount(
        m,
        tenantId,
        row.treasuryAccountId,
        'update',
      );
      const movement = await recordTreasuryMovement(m, {
        account,
        direction: 'OUT',
        amountCents,
        currency,
        category: 'COMPENSATION_PAYOUT',
        paymentMethod: account.kind === 'CASH_BOX' ? 'cash' : 'bank_transfer',
        sourceType: 'compensation_payout',
        sourceId: row.id,
        sourceKey: `compensation_payout:${row.id}`,
        createdByUserId: ctx.actorId,
        reason: row.is_advance ? 'Doctor advance' : 'Doctor payout',
        requireTracked: true,
      });
      if (!movement) {
        throw new AppError(ErrorCode.INVALID_STATE, {
          message: 'Treasury tracking has not started for this clinic',
        });
      }
      const final = firstRow<PayoutRow>(
        await m.query(
          `UPDATE "compensation_payouts"
            SET "status" = 'EXECUTED', "treasuryMovementId" = $3, "executed_by_user_id" = $4,
                "executed_at" = now(), "updated_at" = now()
          WHERE "id" = $1 AND "tenantId" = $2
          RETURNING ${COLUMNS.replace(/p\./g, '')}`,
          [id, tenantId, movement.id, ctx.actorId],
        ),
      );
      await recordTransition(m, tenantId, {
        entityType: 'compensation_payout',
        entityId: id,
        fromStatus: 'REQUESTED',
        toStatus: 'EXECUTED',
        actorId: ctx.actorId,
        selfApproval: decision.selfApproval,
        metadata: {
          staffId: row.staffId,
          amount: fromCents(amountCents),
          movementId: movement.id,
          isAdvance: row.is_advance,
        },
      });
      scheduleFinanceCacheBust(m, tenantId);
      return {
        row: final,
        replay: false,
        selfApproved: decision.selfApproval,
        staffName: staff.name,
      };
    });

    if (!out.replay) {
      this.audit(
        'finance.compensation.payout.executed',
        tenantId,
        ctx.actorId,
        out.row,
        out.staffName,
        out.selfApproved,
      );
    }
    return { ...view(out.row, out.selfApproved), replay: out.replay };
  }

  /** REQUESTED → REJECTED: a reason is required and no movement is written. */
  async reject(
    tenantId: string,
    id: string,
    dto: DecidePayoutDto,
    ctx: { actorId: string | null },
  ) {
    const reason = dto.reason?.trim() ?? '';
    if (reason.length < MIN_REASON)
      throw new AppError(ErrorCode.REASON_REQUIRED);
    const out = await this.dataSource.transaction(async (m) => {
      const row = await this.lock(m, tenantId, id);
      const staff = await loadStaff(m, tenantId, row.staffId);
      if (row.status === 'REJECTED')
        return { row, replay: true, staffName: staff.name };
      if (row.status !== 'REQUESTED') {
        throw new AppError(ErrorCode.INVALID_STATE, {
          message: 'This payout was already executed',
        });
      }
      const final = firstRow<PayoutRow>(
        await m.query(
          `UPDATE "compensation_payouts"
            SET "status" = 'REJECTED', "executed_by_user_id" = $3, "executed_at" = now(),
                "decision_reason" = $4, "updated_at" = now()
          WHERE "id" = $1 AND "tenantId" = $2
          RETURNING ${COLUMNS.replace(/p\./g, '')}`,
          [id, tenantId, ctx.actorId, reason],
        ),
      );
      await recordTransition(m, tenantId, {
        entityType: 'compensation_payout',
        entityId: id,
        fromStatus: 'REQUESTED',
        toStatus: 'REJECTED',
        actorId: ctx.actorId,
        reason,
        metadata: { staffId: row.staffId, amount: Number(row.amount) },
      });
      scheduleFinanceCacheBust(m, tenantId);
      return { row: final, replay: false, staffName: staff.name };
    });
    if (!out.replay) {
      this.audit(
        'finance.compensation.payout.rejected',
        tenantId,
        ctx.actorId,
        out.row,
        out.staffName,
        false,
      );
    }
    return { ...view(out.row), replay: out.replay };
  }

  private async lock(
    m: EntityManager,
    tenantId: string,
    id: string,
  ): Promise<PayoutRow> {
    const [row] = (await m.query(
      `SELECT ${COLUMNS} FROM "compensation_payouts" p
        WHERE p."id" = $1 AND p."tenantId" = $2 FOR UPDATE OF p`,
      [id, tenantId],
    )) as PayoutRow[];
    if (!row) {
      throw new AppError(ErrorCode.NOT_FOUND, { message: 'Payout not found' });
    }
    return row;
  }

  private audit(
    action:
      | 'finance.compensation.payout.requested'
      | 'finance.compensation.payout.executed'
      | 'finance.compensation.payout.rejected',
    tenantId: string,
    actorId: string | null,
    row: PayoutRow,
    staffName: string | null,
    selfApproved: boolean,
  ): void {
    void this.activity.record({
      tenantId,
      actorUserId: actorId,
      branchId: null,
      action,
      entityType: 'compensation_payout',
      entityId: row.id,
      entityLabel: staffName ?? 'Doctor',
      after: {
        status: row.status,
        amount: Number(row.amount),
        currency: row.currency.trim(),
        isAdvance: row.is_advance,
        ...(selfApproved ? { [SELF_APPROVED_KEY]: true } : {}),
      },
    });
  }
}
