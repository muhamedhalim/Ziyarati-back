import type { EntityManager } from 'typeorm';

import { AppError, ErrorCode } from '../../common/errors';
import { fromCents } from '../../common/utils/money.util';
import { isValidTimeZone, todayInZone } from '../analytics/analytics.constants';
import { queryReportingTimezone } from '../analytics/reporting-timezone.sql';
import { assertFinancialDateOpen } from '../finance-periods/period-lock';
import { scheduleFinanceCacheBust } from '../finance-periods/finance-cache-bust';
import {
  isTrackedAt,
  readFinanceSettings,
} from '../finance-periods/finance-settings';
import type {
  TreasuryCategory,
  TreasuryDirection,
  TreasurySourceType,
} from '../../entities/Finance/TreasuryMovement';
import type { TreasuryAccountRef } from './treasury-accounts';

/**
 * THE write path of the treasury ledger (spec 018, internal-hooks §1, T052): a
 * plain function over the caller's `EntityManager`, so it runs inside the
 * caller's transaction and rolls back with it. Called by counter payments,
 * refund completion, the online-capture consumer, the payout mirror, transfers,
 * adjustments and opening balances. Never calls an external service.
 *
 *  - **Tracking start** (Q4, R11): an automatic event that happened before
 *    `treasury_tracking_started_at` (or while it is NULL) writes nothing and the
 *    function returns `null`. User-entered writes (`requireTracked`) refuse
 *    instead.
 *  - **Idempotency**: `UNIQUE (tenantId, source_key)`; a replay returns the
 *    existing movement with `created: false` and changes nothing.
 *  - **Business date** (R8): the branch-local day for a cash box, the clinic
 *    reporting timezone's day otherwise. A user-entered `businessDate` that
 *    falls in a CLOSED month is refused (409 `PERIOD_CLOSED`); an automatic
 *    event is shifted into the first open month with `original_business_date`
 *    kept (SC-009).
 *  - **Currency**: a movement is always in its account's currency (422
 *    `CURRENCY_MISMATCH`).
 *
 *  - **Cash-day rule** (FR-039f, slice 5): for a cash box, let L be the latest
 *    SUBMITTED / APPROVED close date (one indexed statement, read UNDER the
 *    account row lock the close itself takes FOR UPDATE, so a payment racing a
 *    close either lands before it — and is in its expected amount — or sees it).
 *    A movement dated on or before L is refused when the date was user-entered
 *    (409 `CASH_DAY_CLOSED`) and written on L + 1 with the original date kept when
 *    it is an automatic event. The close's own difference movement is exempt
 *    (`bypassCashDayRule`): it posts on the day it corrects.
 */
export interface TreasuryMovementInput {
  account: TreasuryAccountRef;
  direction: TreasuryDirection;
  amountCents: number;
  currency: string;
  category: TreasuryCategory;
  paymentMethod?: string | null;
  /** When the money moved; defaults to now. */
  occurredAt?: Date;
  /** A user-entered, clinic-local `YYYY-MM-DD` date. Omit for automatic events. */
  businessDate?: string;
  sourceType: TreasurySourceType;
  sourceId: string | null;
  sourceKey: string;
  transferGroupId?: string | null;
  reversesMovementId?: string | null;
  createdByUserId?: string | null;
  reason?: string | null;
  /** True for user-entered writes: refuse (409) when treasury tracking has not started. */
  requireTracked?: boolean;
  /** The caller already checked the tracking start for `occurredAt` (saves a statement). */
  skipTrackingCheck?: boolean;
  /** Only the cash-close difference: it posts on the closed day it corrects. */
  bypassCashDayRule?: boolean;
}

export interface RecordedMovement {
  id: string;
  /** False when `source_key` already existed: this call changed nothing. */
  created: boolean;
  accountId: string;
  direction: TreasuryDirection;
  amountCents: number;
  businessDate: string;
  originalBusinessDate: string | null;
}

type MovementRow = {
  id: string;
  accountId: string;
  direction: TreasuryDirection;
  amount: string;
  business_date: string | Date;
  original_business_date: string | Date | null;
};

const asDate = (v: string | Date | null): string | null => {
  if (v === null) return null;
  if (typeof v === 'string') return v.slice(0, 10);
  // pg returns `date` as a local-midnight Date; format it without a UTC shift.
  const y = v.getFullYear();
  const mth = String(v.getMonth() + 1).padStart(2, '0');
  const d = String(v.getDate()).padStart(2, '0');
  return `${y}-${mth}-${d}`;
};

const toRecorded = (r: MovementRow, created: boolean): RecordedMovement => ({
  id: r.id,
  created,
  accountId: r.accountId,
  direction: r.direction,
  amountCents: Math.round(Number(r.amount) * 100),
  businessDate: asDate(r.business_date) as string,
  originalBusinessDate: asDate(r.original_business_date),
});

export async function recordTreasuryMovement(
  m: EntityManager,
  input: TreasuryMovementInput,
): Promise<RecordedMovement | null> {
  const { account } = input;
  const tenantId = account.tenantId;

  if (!Number.isInteger(input.amountCents) || input.amountCents <= 0) {
    throw new AppError(ErrorCode.VALIDATION_ERROR, {
      message: 'A treasury movement needs a positive amount',
    });
  }
  if (input.currency.trim().toUpperCase() !== account.currency) {
    throw new AppError(ErrorCode.CURRENCY_MISMATCH);
  }
  if (account.archivedAt) {
    throw new AppError(ErrorCode.INVALID_STATE, {
      message: 'The account is archived',
    });
  }

  const occurredAt = input.occurredAt ?? new Date();
  if (!input.skipTrackingCheck) {
    const settings = await readFinanceSettings(m, tenantId);
    if (!isTrackedAt(settings.treasuryTrackingStartedAt, occurredAt)) {
      if (input.requireTracked) {
        throw new AppError(ErrorCode.INVALID_STATE, {
          message: 'Treasury tracking has not started for this clinic',
        });
      }
      return null;
    }
  }

  // Replay fast path: a source key that already exists is returned untouched.
  const existing = await findBySourceKey(m, tenantId, input.sourceKey);
  if (existing) return toRecorded(existing, false);

  // The branch-local day for a cash box, the reporting timezone's day otherwise.
  const tz =
    account.kind === 'CASH_BOX' && isValidTimeZone(account.timezone)
      ? account.timezone
      : await queryReportingTimezone(m, tenantId);
  const wanted = input.businessDate ?? todayInZone(tz, occurredAt);
  const mode = input.businessDate ? 'refuse' : 'shift';
  let open = await assertFinancialDateOpen(m, tenantId, wanted, mode);

  // A cash box is only ever read while its owner-level operations (a cash
  // close, a transfer) are not changing it: writers share the row lock.
  if (account.kind === 'CASH_BOX') {
    await m.query(
      `SELECT 1 FROM "treasury_accounts" WHERE "id" = $1 AND "tenantId" = $2 FOR SHARE`,
      [account.id, tenantId],
    );
    if (!input.bypassCashDayRule) {
      const closedThrough = await latestClosedCashDate(m, tenantId, account.id);
      if (closedThrough && open.date <= closedThrough) {
        if (input.businessDate) {
          throw new AppError(ErrorCode.CASH_DAY_CLOSED, {
            publicContext: { closedThrough },
          });
        }
        // An automatic event: the next open day, the original date kept.
        const original = open.originalDate ?? open.date;
        const next = await assertFinancialDateOpen(
          m,
          tenantId,
          addDays(closedThrough, 1),
          'shift',
        );
        open = { date: next.date, originalDate: original };
      }
    }
  }

  const rows = (await m.query(
    `INSERT INTO "treasury_movements"
       ("tenantId", "accountId", "branchId", "direction", "amount", "currency", "category",
        "payment_method", "occurred_at", "business_date", "original_business_date",
        "source_type", "source_id", "source_key", "transfer_group_id",
        "reverses_movement_id", "created_by_user_id", "reason")
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::date,$11::date,$12,$13,$14,$15,$16,$17,$18)
     ON CONFLICT ("tenantId", "source_key") DO NOTHING
     RETURNING "id", "accountId", "direction", "amount", "business_date", "original_business_date"`,
    [
      tenantId,
      account.id,
      account.branchId,
      input.direction,
      fromCents(input.amountCents),
      account.currency,
      input.category,
      input.paymentMethod ?? null,
      occurredAt,
      open.date,
      open.originalDate,
      input.sourceType,
      input.sourceId,
      input.sourceKey,
      input.transferGroupId ?? null,
      input.reversesMovementId ?? null,
      input.createdByUserId ?? null,
      input.reason ?? null,
    ],
  )) as MovementRow[];

  if (rows[0]) {
    scheduleFinanceCacheBust(m, tenantId);
    return toRecorded(rows[0], true);
  }
  // Lost a race on the same source key: the winner's row is the answer.
  const winner = await findBySourceKey(m, tenantId, input.sourceKey);
  if (!winner) {
    throw new AppError(ErrorCode.INTERNAL_ERROR, {
      message: 'Treasury movement vanished after a conflict',
    });
  }
  return toRecorded(winner, false);
}

/**
 * The latest business date whose close is SUBMITTED or APPROVED for a cash box
 * (the FR-039f cut-off), or null when none is. One indexed statement
 * (`IDX_cash_closings_latest_closed`).
 */
export async function latestClosedCashDate(
  m: EntityManager,
  tenantId: string,
  accountId: string,
): Promise<string | null> {
  const rows = (await m.query(
    `SELECT "business_date" FROM "cash_closings"
      WHERE "tenantId" = $1 AND "accountId" = $2 AND "status" IN ('SUBMITTED','APPROVED')
      ORDER BY "business_date" DESC LIMIT 1`,
    [tenantId, accountId],
  )) as Array<{ business_date: string | Date }>;
  return rows[0] ? asDate(rows[0].business_date) : null;
}

/** `YYYY-MM-DD` plus whole days, on the calendar (no timezone involved). */
export function addDays(date: string, days: number): string {
  const [y, mth, d] = date.split('-').map(Number);
  const out = new Date(Date.UTC(y, mth - 1, d + days));
  return out.toISOString().slice(0, 10);
}

async function findBySourceKey(
  m: EntityManager,
  tenantId: string,
  sourceKey: string,
): Promise<MovementRow | null> {
  const rows = (await m.query(
    `SELECT "id", "accountId", "direction", "amount", "business_date", "original_business_date"
       FROM "treasury_movements" WHERE "tenantId" = $1 AND "source_key" = $2`,
    [tenantId, sourceKey],
  )) as MovementRow[];
  return rows[0] ?? null;
}
