import { Injectable } from '@nestjs/common';
import { DataSource, type EntityManager } from 'typeorm';

import { AppError, ErrorCode } from '../../common/errors';
import { fromCents, toCents } from '../../common/utils/money.util';
import {
  BranchScopeService,
  type BranchScope,
} from '../../core/branch-scope/branch-scope.service';
import { PERMISSION } from '../../rbac/rbac.constants';
import { ActivityAuditService } from '../activity-log/activity-audit.service';
import type { FinanceActivityAction } from '../activity-log/finance-activity-actions';
import { isValidTimeZone, todayInZone } from '../analytics/analytics.constants';
import { queryReportingTimezone } from '../analytics/reporting-timezone.sql';
import type { AuthenticatedUser } from '../auth/interfaces/authenticated-user.interface';
import { assertFinancialDateOpen } from '../finance-periods/period-lock';
import { readFinanceSettings } from '../finance-periods/finance-settings';
import { recordTransition } from '../finance-periods/finance-transitions';
import { queryCashDayBreakdown } from './cash-close-breakdown';
import { resolveCashCloseScope } from './cash-close-scope';
import type {
  CashClosePreviewDto,
  DecideAdjustmentDto,
  QueryCashClosingsDto,
  SubmitCashCloseDto,
} from './dto/treasury.dto';
import { loadAccount, type TreasuryAccountRef } from './treasury-accounts';
import { TreasuryAdjustmentsService } from './treasury-adjustments.service';
import { latestClosedCashDate } from './treasury-movements';
import { accountInScope } from './treasury-query.service';

const MIN_REASON = 3;
/** The Treasury tab lists days with cash movements but no close (FR-039a) — this many at most. */
const UNCLOSED_DAYS_LIMIT = 60;
const DEFAULT_WINDOW_DAYS = 30;

type ClosingStatus = 'OPEN' | 'SUBMITTED' | 'APPROVED' | 'REJECTED';

type ClosingRow = {
  id: string;
  tenantId: string;
  branchId: string;
  accountId: string;
  business_date: string | Date;
  status: ClosingStatus;
  latest_submission_id: string | null;
  decided_by_user_id: string | null;
  decided_at: Date | null;
  decision_reason: string | null;
  version: number;
};

type SubmissionRow = {
  id: string;
  cashClosingId: string;
  opening_amount: string;
  cash_in: string;
  cash_out: string;
  expected_amount: string;
  counted_amount: string;
  difference: string;
  reason: string | null;
  adjustmentId: string | null;
  submitted_by_user_id: string | null;
  submitted_at: Date;
  idempotency_key: string;
};

const ymd = (d: string | Date): string =>
  typeof d === 'string'
    ? d.slice(0, 10)
    : `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

const CLOSING_COLUMNS = `"id", "tenantId", "branchId", "accountId", "business_date", "status",
  "latest_submission_id", "decided_by_user_id", "decided_at", "decision_reason", "version"`;
const SUBMISSION_COLUMNS = `"id", "cashClosingId", "opening_amount", "cash_in", "cash_out", "expected_amount",
  "counted_amount", "difference", "reason", "adjustmentId", "submitted_by_user_id", "submitted_at", "idempotency_key"`;

const submissionView = (s: SubmissionRow | null) =>
  s
    ? {
        id: s.id,
        openingAmount: Number(s.opening_amount),
        cashIn: Number(s.cash_in),
        cashOut: Number(s.cash_out),
        expectedAmount: Number(s.expected_amount),
        countedAmount: Number(s.counted_amount),
        difference: Number(s.difference),
        reason: s.reason,
        adjustmentId: s.adjustmentId,
        submittedByUserId: s.submitted_by_user_id,
        submittedAt: s.submitted_at.toISOString(),
      }
    : null;

const closingView = (
  c: ClosingRow,
  s: SubmissionRow | null,
  extra: {
    accountName?: string;
    branchName?: string | null;
    currency?: string;
  } = {},
) => ({
  id: c.id,
  accountId: c.accountId,
  accountName: extra.accountName ?? null,
  branchId: c.branchId,
  branchName: extra.branchName ?? null,
  currency: extra.currency ?? null,
  businessDate: ymd(c.business_date),
  status: c.status,
  version: c.version,
  /** APPROVED with no approver = the system approved a zero-difference close (OD-5). */
  autoApproved: c.status === 'APPROVED' && c.decided_by_user_id === null,
  decidedByUserId: c.decided_by_user_id,
  decidedAt: c.decided_at ? c.decided_at.toISOString() : null,
  decisionReason: c.decision_reason,
  latestSubmission: submissionView(s),
});

/** The cash position of a cash box at the end of a business date, all from the movements ledger. */
export interface CashPosition {
  openingCents: number;
  cashInCents: number;
  cashOutCents: number;
  expectedCents: number;
}

/**
 * The cash a box SHOULD hold at the end of `date` (FR-039b): the balance before the
 * day (`opening`) plus its cash in minus its cash out. One indexed statement. Only
 * cash-box movements exist in a cash box, so card, bank-transfer and gateway money
 * never reach it. A pending (unapproved) difference is not a movement, so it is not
 * counted; a later close starts from the approved count because the difference
 * posts on the day it corrects.
 */
export async function queryCashPosition(
  m: Pick<EntityManager, 'query'>,
  tenantId: string,
  accountId: string,
  date: string,
): Promise<CashPosition> {
  const [row] = (await m.query(
    `SELECT COALESCE(SUM(CASE WHEN "direction" = 'IN' THEN "amount" ELSE -"amount" END)
                     FILTER (WHERE "business_date" < $3::date), 0) AS opening,
            COALESCE(SUM("amount") FILTER (WHERE "business_date" = $3::date AND "direction" = 'IN'), 0) AS cash_in,
            COALESCE(SUM("amount") FILTER (WHERE "business_date" = $3::date AND "direction" = 'OUT'), 0) AS cash_out
       FROM "treasury_movements"
      WHERE "tenantId" = $1 AND "accountId" = $2 AND "business_date" <= $3::date`,
    [tenantId, accountId, date],
  )) as Array<{ opening: string; cash_in: string; cash_out: string }>;
  const openingCents = toCents(row.opening);
  const cashInCents = toCents(row.cash_in);
  const cashOutCents = toCents(row.cash_out);
  return {
    openingCents,
    cashInCents,
    cashOutCents,
    expectedCents: openingCents + cashInCents - cashOutCents,
  };
}

/**
 * The daily cash close (spec 018, FR-039a..g, contracts/api.md §4, tasks T087/T088).
 *
 * Locking (one order everywhere, so nothing deadlocks): the cash box row FOR UPDATE
 * → the close row FOR UPDATE → the adjustment row FOR UPDATE. Counter payments and
 * refunds take the cash box row FOR SHARE inside `recordTreasuryMovement`, so a
 * payment racing a submit either commits first (and is in the expected amount) or
 * waits and then lands on the next business date — never both, never neither (S11).
 *
 * A non-zero difference becomes a PROPOSED `CASH_CLOSE` adjustment: the official
 * balance does not move until the Owner approves it (then ONE movement on the closed
 * day). A zero difference is approved by the system (OD-5). Every submission is kept.
 */
@Injectable()
export class CashClosingService {
  constructor(
    private readonly dataSource: DataSource,
    private readonly branchScope: BranchScopeService,
    private readonly adjustments: TreasuryAdjustmentsService,
    private readonly activity: ActivityAuditService,
  ) {}

  // ── reads ─────────────────────────────────────────────────────────────── //

  async list(
    tenantId: string,
    user: AuthenticatedUser,
    dto: QueryCashClosingsDto,
  ) {
    const scope = await resolveCashCloseScope(this.branchScope, tenantId, user);
    if (dto.branchId && !this.branchScope.isAllowed(scope, dto.branchId)) {
      throw new AppError(ErrorCode.PERMISSION_DENIED);
    }
    const tz = await queryReportingTimezone(this.dataSource, tenantId);
    const to = dto.to ?? todayInZone(tz);
    const from = dto.from ?? addDaysTo(to, -DEFAULT_WINDOW_DAYS);

    const params: unknown[] = [tenantId, scope.branchIds, from, to];
    const where = [
      `c."tenantId" = $1`,
      `($2::uuid[] IS NULL OR c."branchId" = ANY($2::uuid[]))`,
      `c."business_date" BETWEEN $3::date AND $4::date`,
    ];
    if (dto.branchId) {
      params.push(dto.branchId);
      where.push(`c."branchId" = $${params.length}`);
    }
    if (dto.status) {
      params.push(dto.status);
      where.push(`c."status" = $${params.length}`);
    } else {
      // An OPEN row is only a placeholder created by a preview.
      where.push(`c."status" <> 'OPEN'`);
    }
    const from_ = `FROM "cash_closings" c
      JOIN "treasury_accounts" a ON a."id" = c."accountId"
      LEFT JOIN "branches" b ON b."id" = c."branchId"
      LEFT JOIN "cash_closing_submissions" s ON s."id" = c."latest_submission_id"
      WHERE ${where.join(' AND ')}`;
    const [{ count }] = (await this.dataSource.query(
      `SELECT COUNT(*) AS count ${from_}`,
      params,
    )) as Array<{ count: string }>;
    const rows = (await this.dataSource.query(
      `SELECT c."id", c."tenantId", c."branchId", c."accountId", c."business_date", c."status",
              c."latest_submission_id", c."decided_by_user_id", c."decided_at", c."decision_reason", c."version",
              a."name" AS account_name, a."currency", b."name" AS branch_name,
              s."id" AS s_id, s."opening_amount", s."cash_in", s."cash_out", s."expected_amount",
              s."counted_amount", s."difference", s."reason" AS s_reason, s."adjustmentId",
              s."submitted_by_user_id", s."submitted_at"
         ${from_}
        ORDER BY c."business_date" DESC, c."created_at" DESC
        LIMIT ${Number(dto.limit)} OFFSET ${(dto.page - 1) * dto.limit}`,
      params,
    )) as Array<Record<string, any>>;

    const data = rows.map((r) =>
      closingView(
        r as unknown as ClosingRow,
        r.s_id
          ? ({
              id: r.s_id,
              cashClosingId: r.id,
              opening_amount: r.opening_amount,
              cash_in: r.cash_in,
              cash_out: r.cash_out,
              expected_amount: r.expected_amount,
              counted_amount: r.counted_amount,
              difference: r.difference,
              reason: r.s_reason,
              adjustmentId: r.adjustmentId,
              submitted_by_user_id: r.submitted_by_user_id,
              submitted_at: r.submitted_at,
              idempotency_key: '',
            } as SubmissionRow)
          : null,
        {
          accountName: r.account_name,
          branchName: r.branch_name,
          currency: String(r.currency).trim(),
        },
      ),
    );

    return {
      timezone: tz,
      data,
      total: Number(count),
      page: dto.page,
      limit: dto.limit,
      // Page 1 also lists the days that moved cash but were never closed (FR-039a).
      unclosedDays:
        dto.page === 1
          ? await this.unclosedDays(tenantId, scope, from, to)
          : [],
    };
  }

  /** Business dates with cash-box movements but no SUBMITTED / APPROVED close, newest first. */
  private async unclosedDays(
    tenantId: string,
    scope: BranchScope,
    from: string,
    to: string,
  ) {
    const rows = (await this.dataSource.query(
      `SELECT mv."accountId", a."name" AS account_name, mv."branchId", mv."business_date",
              COUNT(*)::int AS movements
         FROM "treasury_movements" mv
         JOIN "treasury_accounts" a ON a."id" = mv."accountId" AND a."kind" = 'CASH_BOX'
        WHERE mv."tenantId" = $1
          AND ($2::uuid[] IS NULL OR mv."branchId" = ANY($2::uuid[]))
          AND mv."business_date" BETWEEN $3::date AND $4::date
          AND mv."category" <> 'OPENING_BALANCE'
          AND NOT EXISTS (
            SELECT 1 FROM "cash_closings" c
             WHERE c."tenantId" = mv."tenantId" AND c."accountId" = mv."accountId"
               AND c."business_date" = mv."business_date" AND c."status" IN ('SUBMITTED','APPROVED'))
        GROUP BY mv."accountId", a."name", mv."branchId", mv."business_date"
        ORDER BY mv."business_date" DESC, a."name"
        LIMIT ${UNCLOSED_DAYS_LIMIT}`,
      [tenantId, scope.branchIds, from, to],
    )) as Array<{
      accountId: string;
      account_name: string;
      branchId: string;
      business_date: string | Date;
      movements: number;
    }>;
    return rows.map((r) => ({
      accountId: r.accountId,
      accountName: r.account_name,
      branchId: r.branchId,
      businessDate: ymd(r.business_date),
      movements: r.movements,
    }));
  }

  /** Server-computed expected cash for a box and date (FR-039b). The first preview creates the OPEN record (FR-039a). */
  async preview(
    tenantId: string,
    user: AuthenticatedUser,
    dto: CashClosePreviewDto,
  ) {
    const scope = await resolveCashCloseScope(this.branchScope, tenantId, user);
    const account = await this.visibleCashBox(
      this.dataSource.manager,
      tenantId,
      dto.accountId,
      scope,
    );
    const tz = await this.accountTimezone(
      this.dataSource.manager,
      tenantId,
      account,
    );
    this.assertNotFuture(dto.businessDate, tz);

    const canSubmit = user.permissions.includes(PERMISSION.CASH_CLOSE_SUBMIT);
    const position = await queryCashPosition(
      this.dataSource,
      tenantId,
      account.id,
      dto.businessDate,
    );
    let closing = await this.findClosing(
      this.dataSource,
      tenantId,
      account.id,
      dto.businessDate,
    );
    // Only someone who can submit creates the placeholder: a read-only viewer must not write.
    if (!closing && canSubmit) {
      await this.dataSource.query(
        `INSERT INTO "cash_closings" ("tenantId", "branchId", "accountId", "business_date")
         VALUES ($1, $2, $3, $4::date)
         ON CONFLICT ("tenantId", "accountId", "business_date") DO NOTHING`,
        [tenantId, account.branchId, account.id, dto.businessDate],
      );
      closing = await this.findClosing(
        this.dataSource,
        tenantId,
        account.id,
        dto.businessDate,
      );
    }
    const [closedThrough, latest, breakdown] = await Promise.all([
      latestClosedCashDate(this.dataSource.manager, tenantId, account.id),
      closing?.latest_submission_id
        ? this.submissionById(
            this.dataSource,
            tenantId,
            closing.latest_submission_id,
          )
        : Promise.resolve(null),
      queryCashDayBreakdown(
        this.dataSource,
        tenantId,
        account,
        dto.businessDate,
      ),
    ]);
    const status: ClosingStatus = closing?.status ?? 'OPEN';
    // A day on or before the latest closed day can no longer be closed (FR-039f).
    const dayClosedByLater =
      closedThrough !== null &&
      dto.businessDate <= closedThrough &&
      status !== 'SUBMITTED' &&
      status !== 'APPROVED';
    return {
      accountId: account.id,
      accountName: account.name,
      branchId: account.branchId,
      currency: account.currency,
      businessDate: dto.businessDate,
      timezone: tz,
      opening: fromCents(position.openingCents),
      cashIn: fromCents(position.cashInCents),
      cashOut: fromCents(position.cashOutCents),
      expected: fromCents(position.expectedCents),
      /** Collected per payment method (invoice order); only `cash` is part of the cash position. */
      collections: breakdown.collections,
      /** The cash box's OUT rows by category; they add up to `cashOut`. */
      cashOutItems: breakdown.cashOutItems,
      status,
      closingId: closing?.id ?? null,
      closedThrough,
      submittable:
        canSubmit &&
        !dayClosedByLater &&
        (status === 'OPEN' || status === 'REJECTED'),
      latestSubmission: submissionView(latest),
      decisionReason: closing?.decision_reason ?? null,
    };
  }

  // ── submit ────────────────────────────────────────────────────────────── //

  async submit(
    tenantId: string,
    dto: SubmitCashCloseDto,
    ctx: { key: string; user: AuthenticatedUser },
  ) {
    const actorId = ctx.user.id ?? null;
    const scope = await resolveCashCloseScope(
      this.branchScope,
      tenantId,
      ctx.user,
    );
    const countedCents = toCents(dto.countedAmount);
    const reason = dto.reason?.trim() || null;

    const outcome = await this.dataSource.transaction(async (m) => {
      const account = await this.visibleCashBox(
        m,
        tenantId,
        dto.accountId,
        scope,
        'update',
      );
      if (account.archivedAt) {
        throw new AppError(ErrorCode.INVALID_STATE, {
          message: 'The account is archived',
        });
      }

      // Replay or reuse, decided under the account lock.
      const [prior] = (await m.query(
        `SELECT ${SUBMISSION_COLUMNS} FROM "cash_closing_submissions"
          WHERE "tenantId" = $1 AND "idempotency_key" = $2`,
        [tenantId, ctx.key],
      )) as SubmissionRow[];
      if (prior) {
        const closingRow = await this.closingById(
          m,
          tenantId,
          prior.cashClosingId,
        );
        if (
          !closingRow ||
          closingRow.accountId !== account.id ||
          ymd(closingRow.business_date) !== dto.businessDate ||
          toCents(prior.counted_amount) !== countedCents ||
          (prior.reason ?? null) !== reason
        ) {
          throw new AppError(ErrorCode.KEY_REUSED);
        }
        return {
          closing: closingRow,
          submission: prior,
          account,
          replay: true,
          auto: false,
        };
      }

      const settings = await readFinanceSettings(m, tenantId);
      if (!settings.treasuryTrackingStartedAt) {
        throw new AppError(ErrorCode.INVALID_STATE, {
          message: 'Treasury tracking has not started for this clinic',
        });
      }
      const tz = await this.accountTimezone(m, tenantId, account);
      this.assertNotFuture(dto.businessDate, tz);
      await assertFinancialDateOpen(m, tenantId, dto.businessDate, 'refuse');

      // The close record: created OPEN on first use, then locked.
      await m.query(
        `INSERT INTO "cash_closings" ("tenantId", "branchId", "accountId", "business_date")
         VALUES ($1, $2, $3, $4::date)
         ON CONFLICT ("tenantId", "accountId", "business_date") DO NOTHING`,
        [tenantId, account.branchId, account.id, dto.businessDate],
      );
      const [closing] = (await m.query(
        `SELECT ${CLOSING_COLUMNS} FROM "cash_closings"
          WHERE "tenantId" = $1 AND "accountId" = $2 AND "business_date" = $3::date FOR UPDATE`,
        [tenantId, account.id, dto.businessDate],
      )) as ClosingRow[];

      if (closing.status === 'APPROVED') {
        throw new AppError(ErrorCode.ALREADY_CLOSED, {
          message: 'This cash close is approved and can no longer be changed',
        });
      }
      if (closing.status === 'SUBMITTED') {
        throw new AppError(ErrorCode.INVALID_STATE, {
          message:
            'This cash close is already submitted and waiting for a decision',
        });
      }
      const closedThrough = await latestClosedCashDate(m, tenantId, account.id);
      if (closedThrough && dto.businessDate <= closedThrough) {
        throw new AppError(ErrorCode.CASH_DAY_CLOSED, {
          publicContext: { closedThrough },
        });
      }

      const position = await queryCashPosition(
        m,
        tenantId,
        account.id,
        dto.businessDate,
      );
      const differenceCents = countedCents - position.expectedCents;
      if (differenceCents !== 0 && (reason?.length ?? 0) < MIN_REASON) {
        throw new AppError(ErrorCode.REASON_REQUIRED, {
          publicContext: { difference: fromCents(differenceCents) },
        });
      }

      let adjustmentId: string | null = null;
      if (differenceCents !== 0) {
        const [adj] = (await m.query(
          `INSERT INTO "treasury_adjustments"
             ("tenantId", "accountId", "amount", "source", "status", "reason",
              "proposed_by_user_id", "cashClosingId")
           VALUES ($1, $2, $3, 'CASH_CLOSE', 'PROPOSED', $4, $5, $6)
           RETURNING "id"`,
          [
            tenantId,
            account.id,
            fromCents(differenceCents),
            reason,
            actorId,
            closing.id,
          ],
        )) as Array<{ id: string }>;
        adjustmentId = adj.id;
      }
      const [submission] = (await m.query(
        `INSERT INTO "cash_closing_submissions"
           ("tenantId", "cashClosingId", "opening_amount", "cash_in", "cash_out", "expected_amount",
            "counted_amount", "difference", "reason", "adjustmentId", "submitted_by_user_id", "idempotency_key")
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
         RETURNING ${SUBMISSION_COLUMNS}`,
        [
          tenantId,
          closing.id,
          fromCents(position.openingCents),
          fromCents(position.cashInCents),
          fromCents(position.cashOutCents),
          fromCents(position.expectedCents),
          fromCents(countedCents),
          fromCents(differenceCents),
          reason,
          adjustmentId,
          actorId,
          ctx.key,
        ],
      )) as SubmissionRow[];

      const auto = differenceCents === 0;
      // TypeORM returns `[rows, affectedCount]` for UPDATE ... RETURNING on Postgres.
      const updateResult = (await m.query(
        auto
          ? `UPDATE "cash_closings"
                SET "status" = 'APPROVED', "latest_submission_id" = $3, "decided_by_user_id" = NULL,
                    "decided_at" = now(), "decision_reason" = NULL, "version" = "version" + 1,
                    "updated_at" = now()
              WHERE "id" = $1 AND "tenantId" = $2 RETURNING ${CLOSING_COLUMNS}`
          : `UPDATE "cash_closings"
                SET "status" = 'SUBMITTED', "latest_submission_id" = $3, "decided_by_user_id" = NULL,
                    "decided_at" = NULL, "decision_reason" = NULL, "version" = "version" + 1,
                    "updated_at" = now()
              WHERE "id" = $1 AND "tenantId" = $2 RETURNING ${CLOSING_COLUMNS}`,
        [closing.id, tenantId, submission.id],
      )) as unknown as [ClosingRow[], number];
      const updated = updateResult[0][0];

      const metadata = {
        businessDate: dto.businessDate,
        expected: fromCents(position.expectedCents),
        counted: fromCents(countedCents),
        difference: fromCents(differenceCents),
        ...(adjustmentId ? { adjustmentId } : {}),
      };
      await recordTransition(m, tenantId, {
        entityType: 'cash_closing',
        entityId: closing.id,
        fromStatus: closing.status,
        toStatus: 'SUBMITTED',
        actorId,
        reason,
        metadata,
      });
      if (auto) {
        // OD-5: a zero difference needs no approver; the system approves it.
        await recordTransition(m, tenantId, {
          entityType: 'cash_closing',
          entityId: closing.id,
          fromStatus: 'SUBMITTED',
          toStatus: 'APPROVED',
          actorId: null,
          metadata,
        });
      }
      return { closing: updated, submission, account, replay: false, auto };
    });

    if (!outcome.replay) {
      this.audit(
        'finance.cash_close.submitted',
        tenantId,
        actorId,
        outcome.closing,
        outcome.account,
        {
          expected: Number(outcome.submission.expected_amount),
          counted: Number(outcome.submission.counted_amount),
          difference: Number(outcome.submission.difference),
        },
      );
      if (outcome.auto) {
        this.audit(
          'finance.cash_close.approved',
          tenantId,
          null,
          outcome.closing,
          outcome.account,
          {
            difference: 0,
          },
        );
      }
    }
    return {
      ...closingView(outcome.closing, outcome.submission, {
        accountName: outcome.account.name,
        currency: outcome.account.currency,
      }),
      replay: outcome.replay,
    };
  }

  // ── decisions ─────────────────────────────────────────────────────────── //

  /** SUBMITTED → APPROVED: the difference is posted (ONE movement) through its adjustment. */
  async approve(
    tenantId: string,
    id: string,
    dto: DecideAdjustmentDto,
    ctx: { user: AuthenticatedUser },
  ) {
    const actorId = ctx.user.id ?? null;
    const scope = await resolveCashCloseScope(
      this.branchScope,
      tenantId,
      ctx.user,
    );
    const decided = await this.decide(
      tenantId,
      id,
      scope,
      async (m, closing, account, submission) => {
        if (closing.status === 'APPROVED') {
          return { replay: true, selfApproved: false };
        }
        if (closing.status !== 'SUBMITTED' || !submission?.adjustmentId) {
          throw new AppError(ErrorCode.INVALID_STATE, {
            message: 'Only a submitted cash close can be approved',
          });
        }
        const adj = await this.adjustments.approveWithin(
          m,
          tenantId,
          submission.adjustmentId,
          dto,
          { actorId, scope },
          true,
        );
        await m.query(
          `UPDATE "cash_closings"
            SET "status" = 'APPROVED', "decided_by_user_id" = $3, "decided_at" = now(),
                "decision_reason" = $4, "version" = "version" + 1, "updated_at" = now()
          WHERE "id" = $1 AND "tenantId" = $2`,
          [closing.id, tenantId, actorId, dto.reason?.trim() || null],
        );
        await recordTransition(m, tenantId, {
          entityType: 'cash_closing',
          entityId: closing.id,
          fromStatus: 'SUBMITTED',
          toStatus: 'APPROVED',
          actorId,
          selfApproval: adj.selfApproved,
          reason: dto.reason?.trim() || null,
          metadata: {
            businessDate: ymd(closing.business_date),
            difference: Number(submission.difference),
            movementId: 'movementId' in adj ? adj.movementId : null,
          },
        });
        return { replay: false, selfApproved: adj.selfApproved };
      },
    );
    if (!decided.replay) {
      this.audit(
        'finance.cash_close.approved',
        tenantId,
        actorId,
        decided.closing,
        decided.account,
        { difference: Number(decided.submission?.difference ?? 0) },
        decided.selfApproved,
      );
    }
    return {
      ...closingView(decided.closing, decided.submission, {
        accountName: decided.account.name,
        currency: decided.account.currency,
      }),
      selfApproved: decided.selfApproved,
      replay: decided.replay,
    };
  }

  /** SUBMITTED → REJECTED: nothing is posted, the reason is kept, a recount may follow. */
  async reject(
    tenantId: string,
    id: string,
    dto: DecideAdjustmentDto,
    ctx: { user: AuthenticatedUser },
  ) {
    const actorId = ctx.user.id ?? null;
    const reason = dto.reason?.trim() ?? '';
    if (reason.length < MIN_REASON)
      throw new AppError(ErrorCode.REASON_REQUIRED);
    const scope = await resolveCashCloseScope(
      this.branchScope,
      tenantId,
      ctx.user,
    );
    const decided = await this.decide(
      tenantId,
      id,
      scope,
      async (m, closing, _account, submission) => {
        if (closing.status === 'REJECTED')
          return { replay: true, selfApproved: false };
        if (closing.status !== 'SUBMITTED' || !submission?.adjustmentId) {
          throw new AppError(ErrorCode.INVALID_STATE, {
            message: 'Only a submitted cash close can be rejected',
          });
        }
        await this.adjustments.rejectWithin(
          m,
          tenantId,
          submission.adjustmentId,
          dto,
          { actorId, scope },
          true,
        );
        await m.query(
          `UPDATE "cash_closings"
            SET "status" = 'REJECTED', "decided_by_user_id" = $3, "decided_at" = now(),
                "decision_reason" = $4, "version" = "version" + 1, "updated_at" = now()
          WHERE "id" = $1 AND "tenantId" = $2`,
          [closing.id, tenantId, actorId, reason],
        );
        await recordTransition(m, tenantId, {
          entityType: 'cash_closing',
          entityId: closing.id,
          fromStatus: 'SUBMITTED',
          toStatus: 'REJECTED',
          actorId,
          reason,
          metadata: {
            businessDate: ymd(closing.business_date),
            difference: Number(submission.difference),
          },
        });
        return { replay: false, selfApproved: false };
      },
    );
    if (!decided.replay) {
      this.audit(
        'finance.cash_close.rejected',
        tenantId,
        actorId,
        decided.closing,
        decided.account,
        { difference: Number(decided.submission?.difference ?? 0) },
      );
    }
    return {
      ...closingView(decided.closing, decided.submission, {
        accountName: decided.account.name,
        currency: decided.account.currency,
      }),
      replay: decided.replay,
    };
  }

  /**
   * One transaction for a decision, taking the locks in the global order: cash box
   * FOR UPDATE → close FOR UPDATE (the adjustment follows inside `fn`). The close
   * is read once without a lock first, only to learn which account to lock.
   */
  private async decide(
    tenantId: string,
    id: string,
    scope: BranchScope,
    fn: (
      m: EntityManager,
      closing: ClosingRow,
      account: TreasuryAccountRef,
      submission: SubmissionRow | null,
    ) => Promise<{ replay: boolean; selfApproved: boolean }>,
  ) {
    const probe = await this.closingById(this.dataSource, tenantId, id);
    if (!probe || !this.branchScope.isAllowed(scope, probe.branchId)) {
      throw new AppError(ErrorCode.NOT_FOUND, {
        message: 'Cash close not found',
      });
    }
    return this.dataSource.transaction(async (m) => {
      const account = await loadAccount(m, tenantId, probe.accountId, 'update');
      const [locked] = (await m.query(
        `SELECT ${CLOSING_COLUMNS} FROM "cash_closings"
          WHERE "id" = $1 AND "tenantId" = $2 FOR UPDATE`,
        [id, tenantId],
      )) as ClosingRow[];
      const submission = locked.latest_submission_id
        ? await this.submissionById(m, tenantId, locked.latest_submission_id)
        : null;
      const result = await fn(m, locked, account, submission);
      const fresh = (await this.closingById(m, tenantId, id)) as ClosingRow;
      return { ...result, closing: fresh, account, submission };
    });
  }

  // ── helpers ───────────────────────────────────────────────────────────── //

  /** A cash box the caller may see (404 for any other account, kind or clinic). */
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

  private async accountTimezone(
    m: Pick<EntityManager, 'query'>,
    tenantId: string,
    account: TreasuryAccountRef,
  ): Promise<string> {
    return isValidTimeZone(account.timezone)
      ? account.timezone
      : queryReportingTimezone(m, tenantId);
  }

  /** A day cannot be closed before it has ended anywhere it began: the branch-local today at the latest. */
  private assertNotFuture(businessDate: string, tz: string): void {
    if (businessDate > todayInZone(tz)) {
      throw new AppError(ErrorCode.VALIDATION_ERROR, {
        message: 'A future business date cannot be closed',
      });
    }
  }

  private async findClosing(
    db: Pick<EntityManager, 'query'>,
    tenantId: string,
    accountId: string,
    date: string,
  ): Promise<ClosingRow | null> {
    const [row] = (await db.query(
      `SELECT ${CLOSING_COLUMNS} FROM "cash_closings"
        WHERE "tenantId" = $1 AND "accountId" = $2 AND "business_date" = $3::date`,
      [tenantId, accountId, date],
    )) as ClosingRow[];
    return row ?? null;
  }

  private async closingById(
    db: Pick<EntityManager, 'query'>,
    tenantId: string,
    id: string,
  ): Promise<ClosingRow | null> {
    const [row] = (await db.query(
      `SELECT ${CLOSING_COLUMNS} FROM "cash_closings" WHERE "id" = $1 AND "tenantId" = $2`,
      [id, tenantId],
    )) as ClosingRow[];
    return row ?? null;
  }

  private async submissionById(
    db: Pick<EntityManager, 'query'>,
    tenantId: string,
    id: string,
  ): Promise<SubmissionRow | null> {
    const [row] = (await db.query(
      `SELECT ${SUBMISSION_COLUMNS} FROM "cash_closing_submissions"
        WHERE "id" = $1 AND "tenantId" = $2`,
      [id, tenantId],
    )) as SubmissionRow[];
    return row ?? null;
  }

  private audit(
    action: Extract<
      FinanceActivityAction,
      | 'finance.cash_close.submitted'
      | 'finance.cash_close.approved'
      | 'finance.cash_close.rejected'
    >,
    tenantId: string,
    actorId: string | null,
    closing: ClosingRow,
    account: TreasuryAccountRef,
    amounts: Record<string, number>,
    selfApproved = false,
  ): void {
    void this.activity.record({
      tenantId,
      actorUserId: actorId,
      branchId: closing.branchId,
      action,
      entityType: 'cash_closing',
      entityId: closing.id,
      entityLabel: account.name,
      after: {
        status: closing.status,
        businessDate: ymd(closing.business_date),
        currency: account.currency,
        ...amounts,
        ...(selfApproved ? { selfApproved: true } : {}),
      },
    });
  }
}

function addDaysTo(date: string, days: number): string {
  const [y, mth, d] = date.split('-').map(Number);
  return new Date(Date.UTC(y, mth - 1, d + days)).toISOString().slice(0, 10);
}
