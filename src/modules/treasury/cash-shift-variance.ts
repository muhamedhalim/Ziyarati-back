import type { EntityManager } from 'typeorm';

import { AppError, ErrorCode } from '../../common/errors';
import { fromCents, toCents } from '../../common/utils/money.util';

/**
 * The reasons behind a shift's variance: how much each one explains, and why. The
 * lines must add up to the absolute variance the SERVER computed, so a shortage is
 * always fully explained and never over-explained. Stored append-only, one round
 * per recording (`cash_shift_variance_reasons`).
 */

/** A reason (and the note that can stand in for one) is at least this long. */
export const MIN_VARIANCE_REASON = 3;

export type VarianceStatus = 'NONE' | 'PENDING' | 'APPROVED' | 'REJECTED';

export interface VarianceReasonInput {
  amount: string;
  reason: string;
}

export interface VarianceLine {
  amountCents: number;
  reason: string;
}

/**
 * Validates the explanation of a variance against the server's own figures.
 *  - no variance: there is nothing to explain (lines sent anyway mean the caller
 *    looked at an outdated figure: refused);
 *  - a variance with lines: every line has a reason, and they add up exactly;
 *  - a variance with only a note and no `reasons` field: the note is the one reason
 *    of the whole amount (a caller that sends `reasons`, even empty, itemises: its
 *    note is never turned into a reason);
 *  - a variance with neither: `REASON_REQUIRED`, with the server's figures.
 */
export function resolveVarianceLines(a: {
  expectedCents: number;
  differenceCents: number;
  reasons: readonly VarianceReasonInput[] | undefined;
  note: string | null;
}): VarianceLine[] {
  const gapCents = Math.abs(a.differenceCents);
  const figures = {
    expected: fromCents(a.expectedCents),
    difference: fromCents(a.differenceCents),
  };
  const lines = (a.reasons ?? []).map((r) => ({
    amountCents: toCents(r.amount),
    reason: r.reason.trim(),
  }));
  if (lines.length === 0) {
    if (gapCents === 0) return [];
    if (a.reasons || (a.note?.length ?? 0) < MIN_VARIANCE_REASON) {
      throw new AppError(ErrorCode.REASON_REQUIRED, { publicContext: figures });
    }
    return [{ amountCents: gapCents, reason: a.note as string }];
  }
  if (lines.some((l) => l.reason.length < MIN_VARIANCE_REASON)) {
    throw new AppError(ErrorCode.REASON_REQUIRED, { publicContext: figures });
  }
  const explainedCents = lines.reduce((s, l) => s + l.amountCents, 0);
  if (explainedCents !== gapCents || lines.some((l) => l.amountCents <= 0)) {
    throw new AppError(ErrorCode.CASH_SHIFT_REASONS_MISMATCH, {
      publicContext: { ...figures, explained: fromCents(explainedCents) },
    });
  }
  return lines;
}

/** Appends one round of reasons (one statement). */
export async function insertVarianceLines(
  m: EntityManager,
  tenantId: string,
  shiftId: string,
  round: number,
  lines: readonly VarianceLine[],
  actorId: string,
): Promise<void> {
  if (lines.length === 0) return;
  await m.query(
    `INSERT INTO "cash_shift_variance_reasons"
       ("tenantId", "shiftId", "round", "position", "amount", "reason", "recorded_by_user_id")
     SELECT $1, $2, $3, l."position", l."amount", l."reason", $4
       FROM unnest($5::int[], $6::numeric[], $7::text[]) AS l("position", "amount", "reason")`,
    [
      tenantId,
      shiftId,
      round,
      actorId,
      lines.map((_, i) => i + 1),
      lines.map((l) => fromCents(l.amountCents)),
      lines.map((l) => l.reason),
    ],
  );
}

type ReasonRow = {
  id: string;
  round: number;
  amount: string;
  reason: string;
  recorded_by_user_id: string;
  recorded_by_name: string | null;
  recorded_at: Date;
};

/** Every recorded reason of a shift, in the order they were recorded. */
export async function queryVarianceReasons(
  m: Pick<EntityManager, 'query'>,
  tenantId: string,
  shiftId: string,
) {
  const rows = (await m.query(
    `SELECT r."id", r."round", r."amount", r."reason", r."recorded_by_user_id",
            u."full_name" AS recorded_by_name, r."recorded_at"
       FROM "cash_shift_variance_reasons" r
       LEFT JOIN "users" u ON u."id" = r."recorded_by_user_id"
      WHERE r."tenantId" = $1 AND r."shiftId" = $2
      ORDER BY r."round", r."position"`,
    [tenantId, shiftId],
  )) as ReasonRow[];
  return rows.map((r) => ({
    id: r.id,
    round: r.round,
    amount: Number(r.amount),
    reason: r.reason,
    recordedByUserId: r.recorded_by_user_id,
    recordedByName: r.recorded_by_name,
    recordedAt: r.recorded_at.toISOString(),
  }));
}
