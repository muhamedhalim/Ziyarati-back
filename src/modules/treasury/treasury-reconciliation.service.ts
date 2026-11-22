import { Injectable } from '@nestjs/common';
import { DataSource } from 'typeorm';

import { AppError, ErrorCode } from '../../common/errors';
import type { BranchScope } from '../../core/branch-scope/branch-scope.service';
import { ActivityAuditService } from '../activity-log/activity-audit.service';
import { CAPTURED_PAYMENT_STATUSES_SQL } from '../payments/payment-status-sql';
import { accountInScope } from './treasury-query.service';
import type {
  MatchMovementDto,
  QueryReconciliationDto,
} from './dto/treasury.dto';

const LIST_LIMIT = 200;

/** Matching movements to statements and the reconciliation view (T058). */
@Injectable()
export class TreasuryReconciliationService {
  constructor(
    private readonly dataSource: DataSource,
    private readonly activity: ActivityAuditService,
  ) {}

  /** One active match per movement; a re-match after an unmatch reuses the row. */
  async match(
    tenantId: string,
    movementId: string,
    dto: MatchMovementDto,
    ctx: { actorId: string | null; scope: BranchScope },
  ) {
    const statementRef = dto.statementRef.trim();
    const movement = await this.visibleMovement(
      tenantId,
      movementId,
      ctx.scope,
    );
    const result = await this.dataSource.transaction(async (m) => {
      const [existing] = (await m.query(
        `SELECT "statement_ref", "unmatched_at" FROM "treasury_movement_matches"
          WHERE "movementId" = $1 AND "tenantId" = $2 FOR UPDATE`,
        [movementId, tenantId],
      )) as Array<{ statement_ref: string; unmatched_at: Date | null }>;
      if (existing && existing.unmatched_at === null) {
        if (existing.statement_ref === statementRef) return { replay: true };
        throw new AppError(ErrorCode.INVALID_STATE, {
          message: 'This movement is already matched; unmatch it first',
        });
      }
      if (existing) {
        await m.query(
          `UPDATE "treasury_movement_matches"
              SET "statement_ref" = $3, "matched_by_user_id" = $4, "matched_at" = now(),
                  "unmatched_at" = NULL, "unmatched_by_user_id" = NULL
            WHERE "movementId" = $1 AND "tenantId" = $2`,
          [movementId, tenantId, statementRef, ctx.actorId],
        );
      } else {
        await m.query(
          `INSERT INTO "treasury_movement_matches" ("movementId", "tenantId", "statement_ref", "matched_by_user_id")
           VALUES ($1, $2, $3, $4)`,
          [movementId, tenantId, statementRef, ctx.actorId],
        );
      }
      return { replay: false };
    });
    if (!result.replay) {
      void this.activity.record({
        tenantId,
        actorUserId: ctx.actorId,
        branchId: movement.branchId,
        action: 'finance.treasury.matched',
        entityType: 'treasury_movement',
        entityId: movementId,
        after: { statementRef },
      });
    }
    return { movementId, matched: true, statementRef, replay: result.replay };
  }

  /** Unmatching keeps the row (history); unmatching an unmatched movement is a replay. */
  async unmatch(
    tenantId: string,
    movementId: string,
    ctx: { actorId: string | null; scope: BranchScope },
  ) {
    const movement = await this.visibleMovement(
      tenantId,
      movementId,
      ctx.scope,
    );
    const rows = (await this.dataSource.query(
      `UPDATE "treasury_movement_matches"
          SET "unmatched_at" = now(), "unmatched_by_user_id" = $3
        WHERE "movementId" = $1 AND "tenantId" = $2 AND "unmatched_at" IS NULL
        RETURNING "statement_ref"`,
      [movementId, tenantId, ctx.actorId],
    )) as Array<{ statement_ref: string }>;
    if (rows[0]) {
      void this.activity.record({
        tenantId,
        actorUserId: ctx.actorId,
        branchId: movement.branchId,
        action: 'finance.treasury.unmatched',
        entityType: 'treasury_movement',
        entityId: movementId,
        before: { statementRef: rows[0].statement_ref },
      });
    }
    return { movementId, matched: false, replay: rows.length === 0 };
  }

  /**
   * The reconciliation view, in three statements: movements without an active
   * match, gateway captures still awaiting their payout (with age), and the
   * existing provider reconciliation exceptions (read-only). The last two are
   * clinic-level and empty for a branch-restricted caller.
   */
  async view(
    tenantId: string,
    dto: QueryReconciliationDto,
    scope: BranchScope,
  ) {
    const unmatched = await this.dataSource.query(
      `SELECT mv."id", mv."accountId", a."name" AS account_name, mv."direction", mv."amount", mv."currency",
              mv."category", mv."business_date", mv."source_type"
         FROM "treasury_movements" mv
         JOIN "treasury_accounts" a ON a."id" = mv."accountId"
         LEFT JOIN "treasury_movement_matches" mt ON mt."movementId" = mv."id"
        WHERE mv."tenantId" = $1
          AND a."kind" = 'BANK'
          AND (mt."movementId" IS NULL OR mt."unmatched_at" IS NOT NULL)
          AND ($2::uuid[] IS NULL OR a."branchId" = ANY($2::uuid[]))
          AND ($3::uuid IS NULL OR mv."accountId" = $3::uuid)
        ORDER BY mv."business_date" DESC, mv."created_at" DESC
        LIMIT ${LIST_LIMIT}`,
      [tenantId, scope.branchIds, dto.accountId ?? null],
    );
    const clinicWide = scope.branchIds === null;
    const awaiting = clinicWide
      ? await this.dataSource.query(
          `SELECT p."id", p."amount", p."currency", p."paid_at",
                  GREATEST(0, FLOOR(EXTRACT(EPOCH FROM (now() - p."paid_at")) / 86400))::int AS age_days
             FROM "payments" p
            WHERE p."tenantId" = $1 AND p."gateway" <> 'counter'
              AND p."purpose" IN ('BOOKING','MANUAL') AND p."deleted_at" IS NULL
              AND p."status" IN (${CAPTURED_PAYMENT_STATUSES_SQL}) AND p."paid_at" IS NOT NULL
              AND NOT EXISTS (SELECT 1 FROM "settlement_items" si
                                JOIN "settlements" st ON st."id" = si."settlement_id"
                               WHERE si."payment_id" = p."id" AND st."status" = 'PAID')
            ORDER BY p."paid_at" ASC
            LIMIT ${LIST_LIMIT}`,
          [tenantId],
        )
      : [];
    const exceptions = clinicWide
      ? await this.dataSource.query(
          `SELECT "id", "kind", "provider", "payment_id", "status", "occurrences", "first_seen_at", "last_seen_at"
             FROM "payment_reconciliation_exceptions"
            WHERE "tenant_id" = $1 AND "status" = 'OPEN'
            ORDER BY "last_seen_at" DESC
            LIMIT ${LIST_LIMIT}`,
          [tenantId],
        )
      : [];
    const ymd = (d: Date | string): string =>
      typeof d === 'string'
        ? d.slice(0, 10)
        : `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    return {
      unmatchedMovements: (unmatched as Array<Record<string, any>>).map(
        (r) => ({
          id: r.id,
          accountId: r.accountId,
          accountName: r.account_name,
          direction: r.direction,
          amount: Number(r.amount),
          currency: String(r.currency).trim(),
          category: r.category,
          businessDate: ymd(r.business_date),
          sourceType: r.source_type,
        }),
      ),
      awaitingPayout: (awaiting as Array<Record<string, any>>).map((r) => ({
        paymentId: r.id,
        amount: Number(r.amount),
        currency: String(r.currency).trim(),
        paidAt: (r.paid_at as Date).toISOString(),
        ageDays: Number(r.age_days),
      })),
      exceptions: (exceptions as Array<Record<string, any>>).map((r) => ({
        id: r.id,
        kind: r.kind,
        provider: r.provider,
        paymentId: r.payment_id,
        occurrences: Number(r.occurrences),
        firstSeenAt: (r.first_seen_at as Date).toISOString(),
        lastSeenAt: (r.last_seen_at as Date).toISOString(),
      })),
    };
  }

  private async visibleMovement(
    tenantId: string,
    movementId: string,
    scope: BranchScope,
  ): Promise<{ id: string; branchId: string | null }> {
    const [row] = (await this.dataSource.query(
      `SELECT mv."id", a."branchId" FROM "treasury_movements" mv
         JOIN "treasury_accounts" a ON a."id" = mv."accountId"
        WHERE mv."id" = $1 AND mv."tenantId" = $2`,
      [movementId, tenantId],
    )) as Array<{ id: string; branchId: string | null }>;
    if (!row || !accountInScope(scope, row.branchId)) {
      throw new AppError(ErrorCode.NOT_FOUND, {
        message: 'Movement not found',
      });
    }
    return row;
  }
}
