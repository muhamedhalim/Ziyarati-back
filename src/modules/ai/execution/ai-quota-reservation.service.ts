import { Injectable, Logger } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { DataSource, EntityManager } from 'typeorm';

import {
  UsageFundedBy,
  UsageService,
} from '../../subscription-billing/usage.service';
import {
  USAGE_METRIC,
  currentPeriodMonth,
} from '../../subscription-billing/usage-metric';
import { LEDGER_TOKENS_SQL } from '../cost/ai-usage-ledger';
import {
  AI_REQUEST_STATE,
  aiRequestStaleMs,
} from '../idempotency/ai-request-execution.service';

export const AI_QUOTA_RESERVATION_KIND = {
  /** An AI turn's chat rounds (`AiExecutionService`). */
  CHAT: 'CHAT',
  /** A clinic indexing embedding call (`OpenAiEmbeddingProvider`, kind CONTENT). */
  EMBEDDING: 'EMBEDDING',
} as const;
export type AiQuotaReservationKind =
  (typeof AI_QUOTA_RESERVATION_KIND)[keyof typeof AI_QUOTA_RESERVATION_KIND];

export const AI_QUOTA_RESERVATION_STATUS = {
  /** Holds the up-front estimate on the plan meter. */
  RESERVED: 'RESERVED',
  /** Settled by the recovery sweep to the ledger's figure; the turn may still finish late. */
  RECOVERED: 'RECOVERED',
  /** Settled by the operation itself to its real cost. Final. */
  SETTLED: 'SETTLED',
} as const;
const KNOWN_STATUS = new Set<string>(
  Object.values(AI_QUOTA_RESERVATION_STATUS),
);

/** Admission result: `UsageService.incrementIfWithinLimit`'s, plus the reservation. */
export interface AiQuotaAdmission {
  applied: boolean;
  used: number;
  limit: number | null;
  fundedBy: UsageFundedBy;
  /** Units held on the meter (0 when refused). */
  units: number;
  /** The durable reservation row, or null when refused. */
  reservationId: string | null;
}

export interface AiQuotaRecoveryResult {
  scanned: number;
  recovered: number;
  skippedAlive: number;
  /** Units handed back to plan meters (reservation larger than the real cost). */
  releasedUnits: number;
  /** Units added to plan meters (rounds the provider billed beyond the estimate). */
  chargedUnits: number;
  /** Reservations whose provider outcome cannot be known from the ledger. */
  outcomeUnknown: number;
  failed: number;
}

/**
 * How old an unsettled reservation must be before the recovery sweep may settle
 * it. Far longer than any real turn or indexing call, and never shorter than
 * twice the request-claim staleness the turn path itself uses.
 */
export function aiQuotaReservationStaleMs(): number {
  const n = Number(process.env.AI_QUOTA_RESERVATION_STALE_MS);
  const floor = aiRequestStaleMs() * 2;
  return Number.isFinite(n) && n > 0
    ? Math.max(n, floor)
    : Math.max(15 * 60_000, floor);
}

/**
 * Durable AI-token reservations on the plan meter (`ai_quota_reservations`).
 *
 * WHY. A turn reserves an estimate before it calls the provider and settles it
 * to the real cost afterwards. The reservation used to live only in memory, so a
 * process that died in between (deploy, OOM, worker loss) left the estimate on
 * the clinic's meter for the rest of the month, and nothing could find it again.
 *
 * HOW IT STAYS EXACT.
 *  - `reserve` writes the meter increment and the reservation row in ONE
 *    transaction: both exist, or neither does.
 *  - `charged_units` is what the reservation holds on the meter right now. Every
 *    settlement locks the row (`FOR UPDATE`) and moves the meter by
 *    `actual - charged_units`, then stores `actual`. Settling the same row twice
 *    therefore moves the meter by zero the second time, and two settlers racing
 *    on one row are serialized by the lock. No path can charge or release the
 *    same tokens twice.
 *  - The meter move is made in the reservation's own plan month, inside the same
 *    transaction as the row update.
 *  - `recoverStale` (the `ai.quotaReservationRecovery` sweep) settles a dead
 *    operation's reservation to what the cost ledger shows the provider billed for
 *    it. A turn that was only slow and finishes afterwards settles once more,
 *    from the recovered figure to its real total, and the row becomes SETTLED.
 *
 * A retried operation key gets a new reservation per attempt. The ledger rows of
 * one attempt are those written between its reservation and the next attempt's
 * (the request claim keeps attempts of one key sequential), so a retry's rounds
 * are never counted against an earlier attempt's reservation.
 */
@Injectable()
export class AiQuotaReservationService {
  private readonly logger = new Logger('AiQuotaReservation');

  constructor(
    private readonly dataSource: DataSource,
    private readonly usage: UsageService,
  ) {}

  /**
   * Admit an operation: try each amount in order (the estimate, then a 1-unit
   * fallback in the tail of the allowance) and record the reservation that was
   * applied, atomically with the meter increment.
   */
  async reserve(p: {
    tenantId: string;
    /** Tenant the operation's ledger rows are written under (defaults to `tenantId`). */
    ledgerTenantId?: string;
    operationKey: string;
    kind: AiQuotaReservationKind;
    amounts: number[];
  }): Promise<AiQuotaAdmission> {
    return this.dataSource.transaction(async (m) => {
      let refused: Omit<AiQuotaAdmission, 'units' | 'reservationId'> = {
        applied: false,
        used: 0,
        limit: null,
        fundedBy: 'none',
      };
      for (const amount of p.amounts) {
        const admission = await this.usage.incrementIfWithinLimit(
          p.tenantId,
          USAGE_METRIC.AI_TOKENS,
          amount,
          m,
        );
        if (admission?.applied) {
          const reservationId = randomUUID();
          await this.insert(m, {
            id: reservationId,
            tenantId: p.tenantId,
            ledgerTenantId: p.ledgerTenantId ?? p.tenantId,
            operationKey: p.operationKey,
            kind: p.kind,
            fundedBy: admission.fundedBy,
            units: amount,
          });
          return { ...admission, units: amount, reservationId };
        }
        if (admission) refused = admission;
      }
      return { ...refused, units: 0, reservationId: null };
    });
  }

  /**
   * The ledger rows of a guest turn are written under the clinic the visitor
   * chose, which is only known after admission. Best-effort: a turn that never
   * gets here has written no ledger rows under that clinic yet.
   */
  async setLedgerTenant(
    reservationId: string | null,
    ledgerTenantId: string,
  ): Promise<void> {
    if (!reservationId) return;
    await this.dataSource
      .query(
        `UPDATE ai_quota_reservations SET ledger_tenant_id = $2
          WHERE id = $1 AND status <> '${AI_QUOTA_RESERVATION_STATUS.SETTLED}'`,
        [reservationId, ledgerTenantId],
      )
      .catch((err: unknown) =>
        this.logger.warn(
          `ledger tenant update failed (${reservationId}): ${(err as Error)?.message}`,
        ),
      );
  }

  /**
   * Settle a reservation to the operation's real cost. Idempotent: a second call
   * with the same figure moves the meter by zero; a call after SETTLED is a no-op.
   *
   * `legacy` runs only when there is no reservation row to settle (no id, or a row
   * this build did not write). It is the in-memory settlement used before
   * reservations were durable, so behaviour without a row is exactly as before.
   */
  async settle(p: {
    reservationId: string | null;
    actualTokens: number;
    legacy: () => Promise<void>;
  }): Promise<'settled' | 'already-settled' | 'legacy'> {
    if (!p.reservationId) {
      await p.legacy();
      return 'legacy';
    }
    const actual = Math.max(0, Math.round(Number(p.actualTokens) || 0));
    const outcome = await this.dataSource.transaction(async (m) => {
      const row = await this.lock(m, p.reservationId as string);
      if (!row) return 'legacy' as const;
      if (row.status === AI_QUOTA_RESERVATION_STATUS.SETTLED)
        return 'already-settled' as const;
      await this.moveMeter(m, row, actual);
      await m.query(
        `UPDATE ai_quota_reservations
            SET charged_units = $2, actual_tokens = $2, status = '${AI_QUOTA_RESERVATION_STATUS.SETTLED}',
                settled_by = 'TURN', settled_at = now()
          WHERE id = $1`,
        [p.reservationId, actual],
      );
      return 'settled' as const;
    });
    if (outcome === 'legacy') await p.legacy();
    return outcome;
  }

  /**
   * The recovery sweep: settle reservations whose operation died, to the tokens
   * the cost ledger shows the provider billed for that attempt. Bounded per pass;
   * the next tick resumes. `SKIP LOCKED`, so a row a live settlement holds is left
   * to it, and two sweeps never work on the same row.
   */
  async recoverStale(limit = 200): Promise<AiQuotaRecoveryResult> {
    const staleMs = aiQuotaReservationStaleMs();
    const result: AiQuotaRecoveryResult = {
      scanned: 0,
      recovered: 0,
      skippedAlive: 0,
      releasedUnits: 0,
      chargedUnits: 0,
      outcomeUnknown: 0,
      failed: 0,
    };
    const candidates = (await this.dataSource.query(
      `SELECT id FROM ai_quota_reservations
        WHERE status = '${AI_QUOTA_RESERVATION_STATUS.RESERVED}'
          AND created_at < now() - ($1::int * interval '1 millisecond')
        ORDER BY created_at ASC
        LIMIT $2`,
      [staleMs, limit],
    )) as Array<{ id: string }>;
    for (const { id } of candidates) {
      result.scanned += 1;
      try {
        const r = await this.recoverOne(id);
        if (r === 'alive') result.skippedAlive += 1;
        else if (r) {
          result.recovered += 1;
          if (r.delta < 0) result.releasedUnits += -r.delta;
          else result.chargedUnits += r.delta;
          if (r.outcomeUnknown) result.outcomeUnknown += 1;
        }
      } catch (err) {
        result.failed += 1;
        this.logger.error(
          `reservation recovery failed (${id}): ${(err as Error)?.message}`,
        );
      }
    }
    if (result.recovered > 0 || result.failed > 0) {
      this.logger.warn(
        `recovered ${result.recovered} stale AI token reservation(s): released ${result.releasedUnits}, charged ${result.chargedUnits}, unknown outcome ${result.outcomeUnknown}, failed ${result.failed}`,
      );
    }
    return result;
  }

  /** Drop settled rows past retention (default 90 days), in bounded batches. */
  async purgeSettled(batch = 1000): Promise<number> {
    const days = Number(process.env.AI_QUOTA_RESERVATION_RETENTION_DAYS) || 90;
    const res = (await this.dataSource.query(
      `DELETE FROM ai_quota_reservations
        WHERE id IN (
          SELECT id FROM ai_quota_reservations
           WHERE status <> '${AI_QUOTA_RESERVATION_STATUS.RESERVED}'
             AND created_at < now() - ($1::int * interval '1 day')
           ORDER BY created_at ASC
           LIMIT $2)`,
      [Math.max(1, days), batch],
    )) as unknown;
    return Array.isArray(res) && typeof res[1] === 'number' ? res[1] : 0;
  }

  private async recoverOne(
    id: string,
  ): Promise<'alive' | null | { delta: number; outcomeUnknown: boolean }> {
    return this.dataSource.transaction(async (m) => {
      const [row] = (await m.query(
        `SELECT r.id, r.tenant_id, r.ledger_tenant_id, r.operation_key, r.kind,
                r.period_month, r.funded_by, r.charged_units, r.status, r.created_at,
                x.state AS request_state,
                (x.updated_at >= now() - ($2::int * interval '1 millisecond')) AS request_fresh,
                (SELECT min(n.created_at) FROM ai_quota_reservations n
                  WHERE n.tenant_id = r.tenant_id AND n.operation_key = r.operation_key
                    AND n.created_at > r.created_at) AS next_attempt_at
           FROM ai_quota_reservations r
           LEFT JOIN ai_request_executions x
             ON r.kind = '${AI_QUOTA_RESERVATION_KIND.CHAT}'
            AND x.tenant_id = r.tenant_id AND x.idempotency_key = r.operation_key
          WHERE r.id = $1 AND r.status = '${AI_QUOTA_RESERVATION_STATUS.RESERVED}'
          FOR UPDATE OF r SKIP LOCKED`,
        [id, aiRequestStaleMs()],
      )) as ReservationRecoveryRow[];
      if (!row) return null;

      const inFlight =
        row.request_state === AI_REQUEST_STATE.STARTED ||
        row.request_state === AI_REQUEST_STATE.PROVIDER_IN_PROGRESS;
      if (inFlight && row.request_fresh) return 'alive';

      const [ledger] = (await m.query(
        `SELECT COALESCE(SUM(${LEDGER_TOKENS_SQL}),0)::bigint AS tokens,
                COUNT(*) FILTER (WHERE success)::int AS billed_rows
           FROM ai_cost_entries e
          WHERE e.tenant_id = $1
            AND e.request_kind = $2::varchar
            AND CASE WHEN $2::varchar = '${AI_QUOTA_RESERVATION_KIND.CHAT}'
                     THEN starts_with(e.idempotency_key, $3::varchar || ':')
                     ELSE e.idempotency_key = $3::varchar END
            AND e.created_at >= $4
            AND ($5::timestamptz IS NULL OR e.created_at < $5::timestamptz)`,
        [
          row.ledger_tenant_id,
          row.kind,
          row.operation_key,
          row.created_at,
          row.next_attempt_at ?? null,
        ],
      )) as Array<{ tokens: string; billed_rows: number }>;
      const actual = Number(ledger?.tokens ?? 0);

      // What the ledger cannot know: a turn that reached the provider and never
      // finished may have been billed for a round whose usage never came back.
      const outcomeUnknown =
        row.kind === AI_QUOTA_RESERVATION_KIND.CHAT
          ? row.request_state === AI_REQUEST_STATE.PROVIDER_IN_PROGRESS ||
            row.request_state === AI_REQUEST_STATE.UNKNOWN_OUTCOME
          : Number(ledger?.billed_rows ?? 0) === 0;

      const delta = await this.moveMeter(m, row, actual);
      await m.query(
        `UPDATE ai_quota_reservations
            SET charged_units = $2, actual_tokens = $2, status = '${AI_QUOTA_RESERVATION_STATUS.RECOVERED}',
                settled_by = 'RECOVERY', settled_at = now(), outcome_unknown = $3
          WHERE id = $1`,
        [id, actual, outcomeUnknown],
      );
      // Close the dead turn's claim the way a retry of it would (claim() does
      // the same on a stale PROVIDER_IN_PROGRESS row), so it reads as an unknown
      // outcome everywhere instead of "in progress" forever.
      if (row.request_state === AI_REQUEST_STATE.PROVIDER_IN_PROGRESS) {
        await m.query(
          `UPDATE ai_request_executions
              SET state = '${AI_REQUEST_STATE.UNKNOWN_OUTCOME}', error_code = 'STALE_CLAIM', updated_at = now()
            WHERE tenant_id = $1 AND idempotency_key = $2
              AND state = '${AI_REQUEST_STATE.PROVIDER_IN_PROGRESS}'`,
          [row.tenant_id, row.operation_key],
        );
      }
      return { delta, outcomeUnknown };
    });
  }

  private async insert(
    m: EntityManager,
    r: {
      id: string;
      tenantId: string;
      ledgerTenantId: string;
      operationKey: string;
      kind: AiQuotaReservationKind;
      fundedBy: UsageFundedBy;
      units: number;
    },
  ): Promise<void> {
    await m.query(
      `INSERT INTO ai_quota_reservations
         (id, tenant_id, ledger_tenant_id, operation_key, kind, period_month,
          funded_by, reserved_units, charged_units)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $8)`,
      [
        r.id,
        r.tenantId,
        r.ledgerTenantId,
        r.operationKey,
        r.kind,
        currentPeriodMonth(),
        r.fundedBy,
        r.units,
      ],
    );
  }

  private async lock(
    m: EntityManager,
    id: string,
  ): Promise<ReservationRow | null> {
    const rows = (await m.query(
      `SELECT id, tenant_id, period_month, funded_by, charged_units, status
         FROM ai_quota_reservations WHERE id = $1 FOR UPDATE`,
      [id],
    )) as unknown;
    const row = Array.isArray(rows)
      ? (rows[0] as ReservationRow | undefined)
      : undefined;
    // Only a row this table actually holds; anything else is "no row".
    return row && KNOWN_STATUS.has(row.status) ? row : null;
  }

  /** Moves the meter from `charged_units` to `actual`; returns the move. */
  private async moveMeter(
    m: EntityManager,
    row: ReservationRow,
    actual: number,
  ): Promise<number> {
    const delta = actual - Number(row.charged_units);
    if (delta !== 0) {
      await this.usage.adjustReserved(
        row.tenant_id,
        USAGE_METRIC.AI_TOKENS,
        delta,
        {
          fundedBy: row.funded_by,
          manager: m,
          periodMonth: row.period_month,
        },
      );
    }
    return delta;
  }
}

interface ReservationRow {
  id: string;
  tenant_id: string;
  period_month: string;
  funded_by: UsageFundedBy;
  charged_units: string | number;
  status: string;
}

interface ReservationRecoveryRow extends ReservationRow {
  ledger_tenant_id: string;
  operation_key: string;
  kind: AiQuotaReservationKind;
  created_at: Date;
  request_state: string | null;
  request_fresh: boolean | null;
  next_attempt_at: Date | null;
}
