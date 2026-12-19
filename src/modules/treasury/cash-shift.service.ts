import { Injectable } from '@nestjs/common';
import { DataSource, QueryFailedError, type EntityManager } from 'typeorm';

import { AppError, ErrorCode, isUniqueViolation } from '../../common/errors';
import { fromCents, toCents } from '../../common/utils/money.util';
import type { Collections } from '../payments/collection-methods';
import {
  BranchScopeService,
  type BranchScope,
} from '../../core/branch-scope/branch-scope.service';
import { PERMISSION } from '../../rbac/rbac.constants';
import { ActivityAuditService } from '../activity-log/activity-audit.service';
import type { FinanceActivityAction } from '../activity-log/finance-activity-actions';
import type { AuthenticatedUser } from '../auth/interfaces/authenticated-user.interface';
import { assertApprovalAllowed } from '../finance-periods/approval-policy';
import { readFinanceSettings } from '../finance-periods/finance-settings';
import { recordTransition } from '../finance-periods/finance-transitions';
import type {
  CloseCashShiftDto,
  OpenCashShiftDto,
  QueryCashShiftsDto,
  RecordCashShiftVarianceDto,
} from './dto/cash-shift.dto';
import type { DecideAdjustmentDto } from './dto/treasury.dto';
import { queryShiftCollections } from './cash-close-breakdown';
import {
  cashPositionOf,
  queryCashFlowItems,
  queryShiftPosition,
} from './cash-position';
import {
  insertVarianceLines,
  MIN_VARIANCE_REASON,
  queryVarianceReasons,
  resolveVarianceLines,
  type VarianceStatus,
} from './cash-shift-variance';
import { loadAccount, type TreasuryAccountRef } from './treasury-accounts';
import { accountInScope, TreasuryQueryService } from './treasury-query.service';

/** The shift detail lists at most this many movements (a shift is one working day or less). */
const DETAIL_MOVEMENT_LIMIT = 500;

type ShiftStatus = 'OPEN' | 'CLOSED';

type ShiftRow = {
  id: string;
  tenantId: string;
  branchId: string;
  accountId: string;
  status: ShiftStatus;
  opened_by_user_id: string;
  opened_at: Date;
  opening_amount: string;
  system_balance_at_open: string;
  opening_note: string | null;
  closed_by_user_id: string | null;
  closed_at: Date | null;
  cash_in: string | null;
  cash_out: string | null;
  expected_amount: string | null;
  counted_amount: string | null;
  difference: string | null;
  closing_note: string | null;
  closed_on_behalf: boolean;
  open_idempotency_key: string;
  close_idempotency_key: string | null;
  version: number;
  variance_status: VarianceStatus;
  variance_round: number;
  variance_decided_by_user_id: string | null;
  variance_decided_at: Date | null;
  variance_decision_reason: string | null;
};

/** A shift row joined with the names a report needs. */
type ShiftListRow = ShiftRow & {
  account_name: string;
  currency: string;
  branch_name: string | null;
  opened_by_name: string | null;
  closed_by_name: string | null;
  variance_decided_by_name: string | null;
  live_in: string | null;
  live_out: string | null;
  movement_count: number;
};

const COLUMNS = `s."id", s."tenantId", s."branchId", s."accountId", s."status", s."opened_by_user_id",
  s."opened_at", s."opening_amount", s."system_balance_at_open", s."opening_note", s."closed_by_user_id",
  s."closed_at", s."cash_in", s."cash_out", s."expected_amount", s."counted_amount", s."difference",
  s."closing_note", s."closed_on_behalf", s."open_idempotency_key", s."close_idempotency_key", s."version",
  s."variance_status", s."variance_round", s."variance_decided_by_user_id", s."variance_decided_at",
  s."variance_decision_reason"`;

/**
 * The live cash of an OPEN shift is summed from its stamped movements in the same
 * statement as the list (one LATERAL per row); a CLOSED shift reports its frozen figures.
 */
const LIST_SELECT = `SELECT ${COLUMNS},
       a."name" AS account_name, a."currency" AS currency, b."name" AS branch_name,
       uo."full_name" AS opened_by_name, uc."full_name" AS closed_by_name,
       ud."full_name" AS variance_decided_by_name,
       mv.live_in, mv.live_out, mv.movement_count
  FROM "cash_register_shifts" s
  JOIN "treasury_accounts" a ON a."id" = s."accountId"
  LEFT JOIN "branches" b ON b."id" = s."branchId"
  LEFT JOIN "users" uo ON uo."id" = s."opened_by_user_id"
  LEFT JOIN "users" uc ON uc."id" = s."closed_by_user_id"
  LEFT JOIN "users" ud ON ud."id" = s."variance_decided_by_user_id"
  LEFT JOIN LATERAL (
    SELECT COALESCE(SUM(t."amount") FILTER (WHERE t."direction" = 'IN'), 0) AS live_in,
           COALESCE(SUM(t."amount") FILTER (WHERE t."direction" = 'OUT'), 0) AS live_out,
           COUNT(*)::int AS movement_count
      FROM "treasury_movements" t
     WHERE t."tenantId" = s."tenantId" AND t."shiftId" = s."id"
  ) mv ON true`;

/** The list filters. Every value is a bind parameter; a NULL one matches all. */
const LIST_WHERE = `s."tenantId" = $1
  AND ($2::uuid[] IS NULL OR s."branchId" = ANY($2::uuid[]))
  AND ($3::uuid IS NULL OR s."opened_by_user_id" = $3)
  AND ($4::varchar IS NULL OR s."status" = $4)
  AND ($5::uuid IS NULL OR s."branchId" = $5)
  AND ($6::uuid IS NULL OR s."accountId" = $6)
  AND ($7::date IS NULL OR s."opened_at" >= $7::date)
  AND ($8::date IS NULL OR s."opened_at" < ($8::date + 1))`;

/** The ledger balance of a cash box right now (all its movements). */
async function queryLedgerBalanceCents(
  m: Pick<EntityManager, 'query'>,
  tenantId: string,
  accountId: string,
): Promise<number> {
  const [row] = (await m.query(
    `SELECT COALESCE(SUM(CASE WHEN "direction" = 'IN' THEN "amount" ELSE -"amount" END), 0) AS balance
       FROM "treasury_movements" WHERE "tenantId" = $1 AND "accountId" = $2`,
    [tenantId, accountId],
  )) as Array<{ balance: string }>;
  return toCents(row.balance);
}

const iso = (d: Date | null): string | null => (d ? d.toISOString() : null);
const num = (v: string | null): number | null =>
  v === null ? null : Number(v);

function shiftView(r: ShiftListRow, now: Date, collected: Collections) {
  const open = r.status === 'OPEN';
  const openingCents = toCents(r.opening_amount);
  const inCents = open ? toCents(r.live_in ?? 0) : toCents(r.cash_in ?? 0);
  const outCents = open ? toCents(r.live_out ?? 0) : toCents(r.cash_out ?? 0);
  const end = r.closed_at ?? now;
  return {
    id: r.id,
    status: r.status,
    accountId: r.accountId,
    accountName: r.account_name,
    branchId: r.branchId,
    branchName: r.branch_name,
    currency: r.currency.trim(),
    openedByUserId: r.opened_by_user_id,
    openedByName: r.opened_by_name,
    openedAt: r.opened_at.toISOString(),
    openingAmount: fromCents(openingCents),
    /** The ledger balance when the shift opened; `openingVariance` = counted opening − this. */
    systemBalanceAtOpen: Number(r.system_balance_at_open),
    openingVariance: fromCents(
      openingCents - toCents(r.system_balance_at_open),
    ),
    openingNote: r.opening_note,
    cashIn: fromCents(inCents),
    cashOut: fromCents(outCents),
    /**
     * Collected at the counter during the shift per payment method, and in total
     * (before refunds). Only its cash line is part of the expected cash.
     */
    collections: collected.collections,
    collectedTotal: collected.collectedTotal,
    /** Live for an OPEN shift, frozen at close for a CLOSED one. Always computed by the server. */
    expectedAmount: open
      ? fromCents(cashPositionOf(openingCents, inCents, outCents).expectedCents)
      : num(r.expected_amount),
    countedAmount: num(r.counted_amount),
    difference: num(r.difference),
    closedByUserId: r.closed_by_user_id,
    closedByName: r.closed_by_name,
    closedAt: iso(r.closed_at),
    closingNote: r.closing_note,
    closedOnBehalf: r.closed_on_behalf,
    /** Where the explanation of the variance stands (NONE: open, or the count matched). */
    varianceStatus: r.variance_status,
    varianceRound: r.variance_round,
    varianceDecidedByUserId: r.variance_decided_by_user_id,
    varianceDecidedByName: r.variance_decided_by_name,
    varianceDecidedAt: iso(r.variance_decided_at),
    varianceDecisionReason: r.variance_decision_reason,
    durationMinutes: Math.max(
      0,
      Math.floor((end.getTime() - r.opened_at.getTime()) / 60000),
    ),
    movementCount: r.movement_count ?? 0,
  };
}

export type CashShiftView = ReturnType<typeof shiftView>;

/** The views of these shifts, with what each one collected (one statement for all). */
async function shiftViews(
  m: Pick<EntityManager, 'query'>,
  tenantId: string,
  rows: ShiftListRow[],
): Promise<CashShiftView[]> {
  const collected = await queryShiftCollections(
    m,
    tenantId,
    rows.map((r) => r.id),
  );
  const now = new Date();
  return rows.map((r) => shiftView(r, now, collected.get(r.id)!));
}

/**
 * Cash register shifts: a staff member's session on a branch cash box. Opening
 * records the counted cash (immutable afterwards); every physical cash movement
 * of that cash box while the shift is OPEN is stamped with the shift
 * (`recordTreasuryMovement`); closing records the counted cash and freezes the
 * server-computed expected amount and difference.
 *
 * Authorization (on top of the route permission):
 *  - Scope: a holder of `treasury.manage` / `cash_shift.manage` sees every branch
 *    (narrowed for a branch-restricted caller by `BranchScopeService`); anyone
 *    else only the branches they are assigned to. Out of scope = 404.
 *  - Visibility: `cash_shift.read` sees every shift in scope; an operator without
 *    it sees only the shifts they opened.
 *  - Variance: a count that differs from the expected cash is explained by reasons
 *    that add up to it, recorded by whoever may close the shift, and decided by a
 *    holder of `treasury.adjust.approve` (never by the person who recorded them or
 *    whose drawer it was, unless nobody else can: the daily close's own rule). The
 *    decision posts no movement — the daily cash close is the one place a counted
 *    difference reaches the ledger, so it can never be posted twice.
 *  - Closing another staff member's shift needs `cash_shift.manage` (403
 *    `CASH_SHIFT_NOT_OWNER` otherwise).
 *
 * Locking: the cash box row FOR UPDATE → the shift row FOR UPDATE. Movements take
 * the cash box FOR SHARE, so a payment racing a close is either inside the shift
 * (and its expected amount) or after it — never written to a closed shift (a
 * BEFORE INSERT trigger enforces that too). One OPEN shift per cash box and per
 * staff member is enforced by partial unique indexes, so concurrent opens can
 * never produce two.
 */
@Injectable()
export class CashShiftService {
  constructor(
    private readonly dataSource: DataSource,
    private readonly branchScope: BranchScopeService,
    private readonly treasuryQuery: TreasuryQueryService,
    private readonly activity: ActivityAuditService,
  ) {}

  // ── scope ─────────────────────────────────────────────────────────────── //

  private async scopeOf(
    tenantId: string,
    user: AuthenticatedUser,
  ): Promise<BranchScope> {
    const wide =
      user.permissions.includes(PERMISSION.TREASURY_MANAGE) ||
      user.permissions.includes(PERMISSION.CASH_SHIFT_MANAGE);
    if (wide) return this.branchScope.resolve(tenantId, user);
    return {
      branchIds: await this.branchScope.getMembershipBranchIds(
        tenantId,
        user.id,
      ),
    };
  }

  private static canReadAll(user: AuthenticatedUser): boolean {
    return user.permissions.includes(PERMISSION.CASH_SHIFT_READ);
  }

  private static canOperate(user: AuthenticatedUser): boolean {
    return user.permissions.includes(PERMISSION.CASH_SHIFT_OPERATE);
  }

  // ── reads ─────────────────────────────────────────────────────────────── //

  /**
   * The caller's own open shift (with live figures) and the cash boxes they may
   * open a shift on. Drives the shift-start prompt: no prompt when `shift` is set,
   * when `canOpen` is false, or when there is no cash box.
   */
  async current(tenantId: string, user: AuthenticatedUser) {
    const settings = await readFinanceSettings(
      this.dataSource.manager,
      tenantId,
    );
    const trackingStarted = !!settings.treasuryTrackingStartedAt;
    const [own] = (await this.dataSource.query(
      `${LIST_SELECT} WHERE s."tenantId" = $1 AND s."opened_by_user_id" = $2 AND s."status" = 'OPEN'`,
      [tenantId, user.id],
    )) as ShiftListRow[];
    const [shift = null] = await shiftViews(
      this.dataSource,
      tenantId,
      own ? [own] : [],
    );

    let accounts: Array<{
      id: string;
      name: string;
      branchId: string | null;
      branchName: string | null;
      currency: string;
      balance: number;
      openShift: { id: string; openedByName: string | null } | null;
    }> = [];
    if (trackingStarted && CashShiftService.canOperate(user)) {
      const scope = await this.scopeOf(tenantId, user);
      // The treasury listing creates a missing branch cash box, as for the Treasury tab.
      const listed = await this.treasuryQuery.accounts(tenantId, user, {});
      const boxes = listed.data.filter(
        (a) =>
          a.kind === 'CASH_BOX' &&
          !a.archivedAt &&
          accountInScope(scope, a.branchId),
      );
      const openRows = boxes.length
        ? ((await this.dataSource.query(
            `SELECT s."id", s."accountId", u."full_name" AS opened_by_name
               FROM "cash_register_shifts" s
               LEFT JOIN "users" u ON u."id" = s."opened_by_user_id"
              WHERE s."tenantId" = $1 AND s."status" = 'OPEN' AND s."accountId" = ANY($2::uuid[])`,
            [tenantId, boxes.map((b) => b.id)],
          )) as Array<{
            id: string;
            accountId: string;
            opened_by_name: string | null;
          }>)
        : [];
      accounts = boxes.map((b) => {
        const open = openRows.find((o) => o.accountId === b.id);
        return {
          id: b.id,
          name: b.name,
          branchId: b.branchId,
          branchName: b.branchName,
          currency: b.currency,
          balance: b.balance,
          openShift: open
            ? { id: open.id, openedByName: open.opened_by_name }
            : null,
        };
      });
    }
    return {
      trackingStarted,
      shift,
      canOpen:
        trackingStarted &&
        CashShiftService.canOperate(user) &&
        !own &&
        accounts.some((a) => !a.openShift),
      accounts,
    };
  }

  async list(tenantId: string, user: AuthenticatedUser, dto: QueryCashShiftsDto) {
    const scope = await this.scopeOf(tenantId, user);
    if (dto.branchId && !this.branchScope.isAllowed(scope, dto.branchId)) {
      throw new AppError(ErrorCode.PERMISSION_DENIED);
    }
    // An operator without `cash_shift.read` only ever sees their own shifts.
    const onlyUser = CashShiftService.canReadAll(user)
      ? (dto.openedByUserId ?? null)
      : user.id;
    const params: unknown[] = [
      tenantId,
      scope.branchIds,
      onlyUser,
      dto.status ?? null,
      dto.branchId ?? null,
      dto.accountId ?? null,
      dto.from ?? null,
      dto.to ?? null,
    ];
    const page = dto.page ?? 1;
    const limit = dto.limit ?? 20;
    const [rows, [count]] = await Promise.all([
      this.dataSource.query(
        `${LIST_SELECT} WHERE ${LIST_WHERE}
          ORDER BY (s."status" = 'OPEN') DESC, s."opened_at" DESC
          LIMIT $9 OFFSET $10`,
        [...params, limit, (page - 1) * limit],
      ) as Promise<ShiftListRow[]>,
      this.dataSource.query(
        `SELECT COUNT(*)::int AS total FROM "cash_register_shifts" s WHERE ${LIST_WHERE}`,
        params,
      ) as Promise<Array<{ total: number }>>,
    ]);
    return {
      data: await shiftViews(this.dataSource, tenantId, rows),
      total: count.total,
      page,
      limit,
    };
  }

  /**
   * One shift with its movements and who recorded each one, what moved by reason, and
   * the reasons of its variance. Read from ONE snapshot, so on an open shift a payment
   * arriving meanwhile can never be in the list and not in the totals.
   */
  async detail(tenantId: string, user: AuthenticatedUser, id: string) {
    const scope = await this.scopeOf(tenantId, user);
    return this.dataSource.transaction('REPEATABLE READ', (m) =>
      this.detailWithin(m, tenantId, user, scope, id),
    );
  }

  private async detailWithin(
    m: EntityManager,
    tenantId: string,
    user: AuthenticatedUser,
    scope: BranchScope,
    id: string,
  ) {
    const row = await this.visibleShift(m, tenantId, user, scope, id);
    const flow = await queryCashFlowItems(m, tenantId, row.accountId, {
      shiftId: id,
    });
    const varianceReasons = await queryVarianceReasons(m, tenantId, id);
    const movements = (await m.query(
      `SELECT t."id", t."direction", t."amount", t."currency", t."category", t."payment_method",
              t."occurred_at", t."source_type", t."source_id", t."reason",
              COALESCE(t."created_by_user_id", r."processedById") AS actor_id,
              u."full_name" AS actor_name
         FROM "treasury_movements" t
         LEFT JOIN "refunds" r ON t."source_type" = 'refund' AND r."id" = t."source_id"
         LEFT JOIN "users" u ON u."id" = COALESCE(t."created_by_user_id", r."processedById")
        WHERE t."tenantId" = $1 AND t."shiftId" = $2
        ORDER BY t."occurred_at" ASC, t."created_at" ASC
        LIMIT ${DETAIL_MOVEMENT_LIMIT}`,
      [tenantId, id],
    )) as Array<{
      id: string;
      direction: 'IN' | 'OUT';
      amount: string;
      currency: string;
      category: string;
      payment_method: string | null;
      occurred_at: Date;
      source_type: string;
      source_id: string | null;
      reason: string | null;
      actor_id: string | null;
      actor_name: string | null;
    }>;
    const transitions = (await m.query(
      `SELECT f."from_status", f."to_status", f."actor_user_id", f."self_approval", u."full_name" AS actor_name,
              f."reason", f."created_at"
         FROM "finance_state_transitions" f
         LEFT JOIN "users" u ON u."id" = f."actor_user_id"
        WHERE f."tenantId" = $1 AND f."entity_type" = 'cash_shift' AND f."entity_id" = $2
        ORDER BY f."created_at" ASC`,
      [tenantId, id],
    )) as Array<{
      from_status: string | null;
      to_status: string | null;
      actor_user_id: string | null;
      self_approval: boolean;
      actor_name: string | null;
      reason: string | null;
      created_at: Date;
    }>;
    const [view] = await shiftViews(m, tenantId, [row]);
    return {
      ...view,
      /** What moved by reason; each list adds up to `cashIn` / `cashOut`. */
      cashInItems: flow.cashInItems,
      cashOutItems: flow.cashOutItems,
      /** Every recorded reason; the current ones are those of `varianceRound`. */
      varianceReasons,
      /** True when the shift has more movements than the list carries. */
      movementsTruncated: (row.movement_count ?? 0) > movements.length,
      movements: movements.map((mv) => ({
        id: mv.id,
        direction: mv.direction,
        amount: Number(mv.amount),
        currency: mv.currency.trim(),
        category: mv.category,
        paymentMethod: mv.payment_method,
        occurredAt: mv.occurred_at.toISOString(),
        sourceType: mv.source_type,
        sourceId: mv.source_id,
        reason: mv.reason,
        recordedByUserId: mv.actor_id,
        recordedByName: mv.actor_name,
      })),
      history: transitions.map((h) => ({
        fromStatus: h.from_status,
        toStatus: h.to_status,
        actorUserId: h.actor_user_id,
        actorName: h.actor_name,
        note: h.reason,
        selfApproval: h.self_approval,
        at: h.created_at.toISOString(),
      })),
    };
  }

  // ── open ──────────────────────────────────────────────────────────────── //

  async open(
    tenantId: string,
    dto: OpenCashShiftDto,
    ctx: { key: string; user: AuthenticatedUser },
  ) {
    const actorId = ctx.user.id;
    const scope = await this.scopeOf(tenantId, ctx.user);
    const openingCents = toCents(dto.openingAmount);
    const note = dto.note?.trim() || null;

    let outcome: { id: string; account: TreasuryAccountRef; replay: boolean };
    try {
      outcome = await this.dataSource.transaction(async (m) => {
        const account = await this.visibleCashBox(
          m,
          tenantId,
          dto.accountId,
          scope,
          'update',
        );

        // Replay, decided under the cash box lock.
        const [prior] = (await m.query(
          `SELECT ${COLUMNS} FROM "cash_register_shifts" s
            WHERE s."tenantId" = $1 AND s."open_idempotency_key" = $2`,
          [tenantId, ctx.key],
        )) as ShiftRow[];
        if (prior) {
          if (
            prior.accountId !== account.id ||
            prior.opened_by_user_id !== actorId ||
            toCents(prior.opening_amount) !== openingCents
          ) {
            throw new AppError(ErrorCode.KEY_REUSED);
          }
          return { id: prior.id, account, replay: true };
        }

        if (account.archivedAt) {
          throw new AppError(ErrorCode.INVALID_STATE, {
            message: 'The cash box is archived',
          });
        }
        const settings = await readFinanceSettings(m, tenantId);
        if (!settings.treasuryTrackingStartedAt) {
          throw new AppError(ErrorCode.INVALID_STATE, {
            message: 'Treasury tracking has not started for this clinic',
          });
        }
        const [busy] = (await m.query(
          `SELECT "opened_by_user_id" FROM "cash_register_shifts"
            WHERE "tenantId" = $1 AND "accountId" = $2 AND "status" = 'OPEN'`,
          [tenantId, account.id],
        )) as Array<{ opened_by_user_id: string }>;
        if (busy) {
          throw new AppError(
            busy.opened_by_user_id === actorId
              ? ErrorCode.CASH_SHIFT_USER_HAS_OPEN
              : ErrorCode.CASH_SHIFT_ALREADY_OPEN,
          );
        }
        const systemCents = await queryLedgerBalanceCents(
          m,
          tenantId,
          account.id,
        );
        const [created] = (await m.query(
          `INSERT INTO "cash_register_shifts"
             ("tenantId", "branchId", "accountId", "opened_by_user_id", "opening_amount",
              "system_balance_at_open", "opening_note", "open_idempotency_key")
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
           RETURNING "id"`,
          [
            tenantId,
            account.branchId,
            account.id,
            actorId,
            fromCents(openingCents),
            fromCents(systemCents),
            note,
            ctx.key,
          ],
        )) as Array<{ id: string }>;
        await recordTransition(m, tenantId, {
          entityType: 'cash_shift',
          entityId: created.id,
          fromStatus: null,
          toStatus: 'OPEN',
          actorId,
          reason: note,
          metadata: {
            accountId: account.id,
            openingAmount: fromCents(openingCents),
            systemBalance: fromCents(systemCents),
          },
        });
        return { id: created.id, account, replay: false };
      });
    } catch (err) {
      throw this.mapOpenConflict(err);
    }

    const view = await this.byId(tenantId, outcome.id);
    if (!outcome.replay) {
      this.audit('finance.cash_shift.opened', tenantId, actorId, view, {
        openingAmount: view.openingAmount,
        systemBalanceAtOpen: view.systemBalanceAtOpen,
      });
    }
    return { ...view, replay: outcome.replay };
  }

  // ── close ─────────────────────────────────────────────────────────────── //

  async close(
    tenantId: string,
    id: string,
    dto: CloseCashShiftDto,
    ctx: { key: string; user: AuthenticatedUser },
  ) {
    const actorId = ctx.user.id;
    const scope = await this.scopeOf(tenantId, ctx.user);
    const countedCents = toCents(dto.countedAmount);
    const note = dto.note?.trim() || null;
    const mayCloseOthers = ctx.user.permissions.includes(
      PERMISSION.CASH_SHIFT_MANAGE,
    );

    const outcome = await this.dataSource.transaction(async (m) => {
      const [peek] = (await m.query(
        `SELECT s."accountId", s."branchId", s."opened_by_user_id" FROM "cash_register_shifts" s
          WHERE s."id" = $1 AND s."tenantId" = $2`,
        [id, tenantId],
      )) as Array<{
        accountId: string;
        branchId: string;
        opened_by_user_id: string;
      }>;
      if (!peek || !accountInScope(scope, peek.branchId)) {
        throw new AppError(ErrorCode.NOT_FOUND, {
          message: 'Shift not found',
        });
      }
      const isOpener = peek.opened_by_user_id === actorId;
      if (!isOpener && !mayCloseOthers) {
        throw new AppError(ErrorCode.CASH_SHIFT_NOT_OWNER);
      }
      // Lock order: cash box → shift (the same order every movement and open uses).
      await loadAccount(m, tenantId, peek.accountId, 'update');
      const [shift] = (await m.query(
        `SELECT ${COLUMNS} FROM "cash_register_shifts" s
          WHERE s."id" = $1 AND s."tenantId" = $2 FOR UPDATE`,
        [id, tenantId],
      )) as ShiftRow[];

      if (shift.status === 'CLOSED') {
        if (
          shift.close_idempotency_key === ctx.key &&
          toCents(shift.counted_amount ?? 0) === countedCents &&
          shift.closed_by_user_id === actorId
        ) {
          return { replay: true };
        }
        if (shift.close_idempotency_key === ctx.key) {
          throw new AppError(ErrorCode.KEY_REUSED);
        }
        throw new AppError(ErrorCode.ALREADY_CLOSED, {
          message: 'This shift is already closed',
        });
      }

      const position = await queryShiftPosition(
        m,
        tenantId,
        shift.id,
        toCents(shift.opening_amount),
      );
      const differenceCents = countedCents - position.expectedCents;
      const lines = resolveVarianceLines({
        expectedCents: position.expectedCents,
        differenceCents,
        reasons: dto.reasons,
        note,
      });
      await insertVarianceLines(m, tenantId, shift.id, 1, lines, actorId);
      await m.query(
        `UPDATE "cash_register_shifts"
            SET "status" = 'CLOSED', "closed_by_user_id" = $3, "closed_at" = now(),
                "cash_in" = $4, "cash_out" = $5, "expected_amount" = $6, "counted_amount" = $7,
                "difference" = $8, "closing_note" = $9, "closed_on_behalf" = $10,
                "close_idempotency_key" = $11, "variance_status" = $12, "variance_round" = $13,
                "version" = "version" + 1, "updated_at" = now()
          WHERE "id" = $1 AND "tenantId" = $2 AND "status" = 'OPEN'`,
        [
          shift.id,
          tenantId,
          actorId,
          fromCents(position.cashInCents),
          fromCents(position.cashOutCents),
          fromCents(position.expectedCents),
          fromCents(countedCents),
          fromCents(differenceCents),
          note,
          !isOpener,
          ctx.key,
          lines.length ? 'PENDING' : 'NONE',
          lines.length ? 1 : 0,
        ],
      );
      await recordTransition(m, tenantId, {
        entityType: 'cash_shift',
        entityId: shift.id,
        fromStatus: 'OPEN',
        toStatus: 'CLOSED',
        actorId,
        reason: note,
        metadata: {
          accountId: shift.accountId,
          openingAmount: fromCents(position.openingCents),
          cashIn: fromCents(position.cashInCents),
          cashOut: fromCents(position.cashOutCents),
          expected: fromCents(position.expectedCents),
          counted: fromCents(countedCents),
          difference: fromCents(differenceCents),
          ...(lines.length ? { reasons: lines.length } : {}),
          ...(isOpener ? {} : { onBehalfOf: shift.opened_by_user_id }),
        },
      });
      return { replay: false };
    });

    const view = await this.byId(tenantId, id);
    if (!outcome.replay) {
      this.audit('finance.cash_shift.closed', tenantId, actorId, view, {
        expectedAmount: view.expectedAmount ?? 0,
        countedAmount: view.countedAmount ?? 0,
        difference: view.difference ?? 0,
        ...(view.closedOnBehalf ? { closedOnBehalf: 1 } : {}),
      });
    }
    return { ...view, replay: outcome.replay };
  }

  // ── variance: recording it again, and deciding it ─────────────────────── //

  /** REJECTED → PENDING: a new round of reasons; the rejected ones are kept. */
  async recordVariance(
    tenantId: string,
    id: string,
    dto: RecordCashShiftVarianceDto,
    user: AuthenticatedUser,
  ) {
    const scope = await this.scopeOf(tenantId, user);
    const replay = await this.dataSource.transaction(async (m) => {
      const shift = await this.lockShift(m, tenantId, scope, id);
      if (
        shift.opened_by_user_id !== user.id &&
        !user.permissions.includes(PERMISSION.CASH_SHIFT_MANAGE)
      ) {
        throw new AppError(ErrorCode.CASH_SHIFT_NOT_OWNER);
      }
      if (!['PENDING', 'REJECTED'].includes(shift.variance_status)) {
        throw new AppError(ErrorCode.INVALID_STATE, {
          message: 'This shift has no variance reasons to record',
        });
      }
      const lines = resolveVarianceLines({
        expectedCents: toCents(shift.expected_amount ?? 0),
        differenceCents: toCents(shift.difference ?? 0),
        reasons: dto.reasons,
        note: null,
      });
      if (shift.variance_status === 'PENDING') {
        // A retry of the recording that is already waiting changes nothing.
        const current = (await queryVarianceReasons(m, tenantId, id)).filter(
          (r) => r.round === shift.variance_round,
        );
        const same =
          current.length === lines.length &&
          current.every(
            (r, i) =>
              r.recordedByUserId === user.id &&
              r.reason === lines[i].reason &&
              toCents(r.amount) === lines[i].amountCents,
          );
        if (same) return true;
        throw new AppError(ErrorCode.INVALID_STATE, {
          message: 'The recorded reasons are waiting for a decision',
        });
      }
      const round = shift.variance_round + 1;
      await insertVarianceLines(m, tenantId, id, round, lines, user.id);
      await m.query(
        `UPDATE "cash_register_shifts"
            SET "variance_status" = 'PENDING', "variance_round" = $3,
                "variance_decided_by_user_id" = NULL, "variance_decided_at" = NULL,
                "variance_decision_reason" = NULL, "version" = "version" + 1, "updated_at" = now()
          WHERE "id" = $1 AND "tenantId" = $2`,
        [id, tenantId, round],
      );
      await recordTransition(m, tenantId, {
        entityType: 'cash_shift',
        entityId: id,
        fromStatus: 'VARIANCE_REJECTED',
        toStatus: 'VARIANCE_PENDING',
        actorId: user.id,
        metadata: {
          round,
          reasons: lines.length,
          difference: Number(shift.difference),
        },
      });
      return false;
    });
    const view = await this.byId(tenantId, id);
    if (!replay) {
      this.audit(
        'finance.cash_shift.variance_recorded',
        tenantId,
        user.id,
        view,
        {
          difference: view.difference ?? 0,
        },
      );
    }
    return { ...view, replay };
  }

  /**
   * PENDING → APPROVED / REJECTED (a rejection needs a reason). Nothing is posted: see
   * the class comment. Repeating the decision that was taken is a no-op replay.
   */
  async decideVariance(
    tenantId: string,
    id: string,
    decision: 'APPROVED' | 'REJECTED',
    dto: DecideAdjustmentDto,
    user: AuthenticatedUser,
  ) {
    const reason = dto.reason?.trim() || null;
    if (
      decision === 'REJECTED' &&
      (reason?.length ?? 0) < MIN_VARIANCE_REASON
    ) {
      throw new AppError(ErrorCode.REASON_REQUIRED);
    }
    const scope = await this.scopeOf(tenantId, user);
    const outcome = await this.dataSource.transaction(async (m) => {
      // Only a shift the caller may see can be decided (404 otherwise).
      await this.visibleShift(m, tenantId, user, scope, id);
      const shift = await this.lockShift(m, tenantId, scope, id);
      if (shift.variance_status === decision) {
        return { replay: true, selfApproved: false };
      }
      if (shift.variance_status !== 'PENDING') {
        throw new AppError(ErrorCode.INVALID_STATE, {
          message: 'Only a variance waiting for approval can be decided',
        });
      }
      let selfApproved = false;
      if (decision === 'APPROVED') {
        const [recorded] = (await queryVarianceReasons(m, tenantId, id)).filter(
          (r) => r.round === shift.variance_round,
        );
        // Their own explanation, or their own drawer: both are self-approval.
        const own =
          shift.opened_by_user_id === user.id ||
          recorded.recordedByUserId === user.id;
        const allowed = await assertApprovalAllowed(
          m,
          tenantId,
          user.id,
          own ? user.id : recorded.recordedByUserId,
          PERMISSION.TREASURY_ADJUST_APPROVE,
        );
        selfApproved = allowed.selfApproval;
      }
      await m.query(
        `UPDATE "cash_register_shifts"
            SET "variance_status" = $3, "variance_decided_by_user_id" = $4,
                "variance_decided_at" = now(), "variance_decision_reason" = $5,
                "version" = "version" + 1, "updated_at" = now()
          WHERE "id" = $1 AND "tenantId" = $2`,
        [id, tenantId, decision, user.id, reason],
      );
      await recordTransition(m, tenantId, {
        entityType: 'cash_shift',
        entityId: id,
        fromStatus: 'VARIANCE_PENDING',
        toStatus: `VARIANCE_${decision}`,
        actorId: user.id,
        selfApproval: selfApproved,
        reason,
        metadata: {
          round: shift.variance_round,
          difference: Number(shift.difference),
        },
      });
      return { replay: false, selfApproved };
    });
    const view = await this.byId(tenantId, id);
    if (!outcome.replay) {
      this.audit(
        decision === 'APPROVED'
          ? 'finance.cash_shift.variance_approved'
          : 'finance.cash_shift.variance_rejected',
        tenantId,
        user.id,
        view,
        {
          difference: view.difference ?? 0,
          ...(outcome.selfApproved ? { selfApproved: true } : {}),
        },
      );
    }
    return { ...view, ...outcome };
  }

  // ── helpers ───────────────────────────────────────────────────────────── //

  /** A shift the caller may see (404 for anything else, including another clinic's). */
  private async visibleShift(
    m: Pick<EntityManager, 'query'>,
    tenantId: string,
    user: AuthenticatedUser,
    scope: BranchScope,
    id: string,
  ): Promise<ShiftListRow> {
    const [row] = (await m.query(
      `${LIST_SELECT} WHERE s."id" = $1 AND s."tenantId" = $2`,
      [id, tenantId],
    )) as ShiftListRow[];
    if (
      !row ||
      !accountInScope(scope, row.branchId) ||
      (!CashShiftService.canReadAll(user) && row.opened_by_user_id !== user.id)
    ) {
      throw new AppError(ErrorCode.NOT_FOUND, { message: 'Shift not found' });
    }
    return row;
  }

  /** The shift row, locked; 404 outside the caller's branches. */
  private async lockShift(
    m: EntityManager,
    tenantId: string,
    scope: BranchScope,
    id: string,
  ): Promise<ShiftRow> {
    const [shift] = (await m.query(
      `SELECT ${COLUMNS} FROM "cash_register_shifts" s
        WHERE s."id" = $1 AND s."tenantId" = $2 FOR UPDATE`,
      [id, tenantId],
    )) as ShiftRow[];
    if (!shift || !accountInScope(scope, shift.branchId)) {
      throw new AppError(ErrorCode.NOT_FOUND, { message: 'Shift not found' });
    }
    return shift;
  }

  private async byId(tenantId: string, id: string): Promise<CashShiftView> {
    const [row] = (await this.dataSource.query(
      `${LIST_SELECT} WHERE s."id" = $1 AND s."tenantId" = $2`,
      [id, tenantId],
    )) as ShiftListRow[];
    const [view] = await shiftViews(this.dataSource, tenantId, [row]);
    return view;
  }

  /** A cash box in the caller's scope (404 for any other account, kind or clinic). */
  private async visibleCashBox(
    m: EntityManager,
    tenantId: string,
    accountId: string,
    scope: BranchScope,
    lock?: 'update',
  ): Promise<TreasuryAccountRef> {
    const account = await loadAccount(m, tenantId, accountId, lock);
    if (
      account.kind !== 'CASH_BOX' ||
      !accountInScope(scope, account.branchId)
    ) {
      throw new AppError(ErrorCode.NOT_FOUND, {
        message: 'Cash box not found',
      });
    }
    return account;
  }

  /** A concurrent open that lost the race on a partial unique index → a typed 409. */
  private mapOpenConflict(err: unknown): unknown {
    if (!isUniqueViolation(err)) return err;
    const constraint = (
      (err as QueryFailedError).driverError as { constraint?: string }
    )?.constraint;
    if (constraint === 'UQ_cash_register_shifts_open_account') {
      return new AppError(ErrorCode.CASH_SHIFT_ALREADY_OPEN);
    }
    if (constraint === 'UQ_cash_register_shifts_open_user') {
      return new AppError(ErrorCode.CASH_SHIFT_USER_HAS_OPEN);
    }
    if (constraint === 'UQ_cash_register_shifts_open_key') {
      return new AppError(ErrorCode.KEY_REUSED);
    }
    return err;
  }

  private audit(
    action: Extract<FinanceActivityAction, `finance.cash_shift.${string}`>,
    tenantId: string,
    actorId: string,
    shift: CashShiftView,
    amounts: Record<string, number | true>,
  ): void {
    void this.activity.record({
      tenantId,
      actorUserId: actorId,
      branchId: shift.branchId,
      action,
      entityType: 'cash_shift',
      entityId: shift.id,
      entityLabel: shift.accountName,
      after: {
        status: shift.status,
        currency: shift.currency,
        openedByUserId: shift.openedByUserId,
        ...amounts,
      },
    });
  }
}
