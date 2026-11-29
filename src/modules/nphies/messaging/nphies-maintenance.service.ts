import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';

import { JOB, QUEUE } from '../../../queue/queue.constants';
import { NphiesCredentialService } from '../config/credential.service';
import { TransmitGuardService } from '../transport/transmit-guard';
import { NphiesLedgerService } from './nphies-ledger.service';
import { NPHIES_RESEND_CONFIG } from './nphies-transmit.service';
import {
  DEFAULT_RESEND_CONFIG,
  decideAfterUnknown,
  kindOfEvent,
  resendDelayMs,
} from './resend-policy';
import type { ResendConfig } from './resend-policy';

export interface SweepReport {
  recoveredStuck: number;
  enqueued: number;
  heldStillBlocked: number;
  credentialsWiped: number;
  /** OUTCOME_UNKNOWN rows whose resend budget was already spent (a crash after the last attempt): stalled, not resent. */
  stalledBudgetSpent: number;
  /** Set only when the run stopped early because its lock was lost. The rows left are picked up by the next run. */
  lockLost?: true;
}

export const SWEEP_SLOT_MS = 5 * 60_000;
const HELD_REASONS = [
  'NO_USABLE_CREDENTIAL',
  'TRANSMISSION_DISABLED',
  'ENVIRONMENT_MISMATCH',
];

/**
 * The NPHIES maintenance sweep (spec 020, task T087; PRD-CHK013/014).
 * Bounded (a batch limit per run) and it NEVER regenerates a message: it only
 *  1. turns a SENDING row stuck past `stuckAfterMs` into OUTCOME_UNKNOWN (crash recovery, the bytes are frozen),
 *  2. re-enqueues OUTCOME_UNKNOWN rows whose backoff has passed, and
 *  3. re-enqueues rows held by NO_USABLE_CREDENTIAL or TRANSMISSION_DISABLED once the guard allows them.
 * Enqueueing goes through the outbox with a per-slot deterministic key, so repeated sweeps never double-enqueue.
 */
@Injectable()
export class NphiesMaintenanceService {
  private readonly logger = new Logger('NphiesMaintenance');

  constructor(
    @InjectDataSource() private readonly dataSource: DataSource,
    private readonly ledger: NphiesLedgerService,
    private readonly guard: TransmitGuardService,
    private readonly credentials: NphiesCredentialService,
    @Optional()
    @Inject(NPHIES_RESEND_CONFIG)
    private readonly resendConfig: ResendConfig = DEFAULT_RESEND_CONFIG,
  ) {}

  /**
   * Counts of open work for the PHI-free gauges (T166). Whole-platform numbers: no tenant, no id, no label other than
   * the closed mismatch-check name.
   */
  async openCounts(): Promise<{
    outcomeUnknown: number;
    stalled: number;
    quarantine: number;
    mismatchByCheck: Record<string, number>;
  }> {
    const [msg] = (await this.dataSource.query(
      `SELECT count(*) FILTER (WHERE state = 'OUTCOME_UNKNOWN')::int AS unknown,
              count(*) FILTER (WHERE state = 'STALLED')::int AS stalled
         FROM nphies_messages WHERE direction = 'OUTBOUND'`,
    )) as Array<{ unknown: number; stalled: number }>;
    const [q] = (await this.dataSource.query(
      `SELECT count(*)::int AS n FROM nphies_quarantine WHERE status = 'OPEN'`,
    )) as Array<{ n: number }>;
    const checks = (await this.dataSource.query(
      `SELECT c->>'check' AS check, count(*)::int AS n
         FROM nphies_payment_reconciliations r, jsonb_array_elements(r.mismatch_checks) c
        WHERE r.status = 'MISMATCH'
        GROUP BY 1`,
    )) as Array<{ check: string; n: number }>;
    const mismatchByCheck: Record<string, number> = {};
    for (const c of checks) if (c.check) mismatchByCheck[c.check] = c.n;
    return {
      outcomeUnknown: msg?.unknown ?? 0,
      stalled: msg?.stalled ?? 0,
      quarantine: q?.n ?? 0,
      mismatchByCheck,
    };
  }

  /**
   * `keepAlive` renews the caller's lock between rows and returns false once the lock is lost; the sweep then stops
   * without error (nothing is half-done: every row is one idempotent enqueue).
   */
  async sweep(
    now: Date = new Date(),
    opts: {
      stuckAfterMs?: number;
      batch?: number;
      keepAlive?: () => Promise<boolean>;
    } = {},
  ): Promise<SweepReport> {
    const stuckAfterMs = opts.stuckAfterMs ?? 10 * 60_000;
    const batch = opts.batch ?? 100;
    const report: SweepReport = {
      recoveredStuck: 0,
      enqueued: 0,
      heldStillBlocked: 0,
      credentialsWiped: 0,
      stalledBudgetSpent: 0,
    };

    report.recoveredStuck = await this.ledger.recoverStuckSending(
      new Date(now.getTime() - stuckAfterMs),
      new Date(now.getTime() + resendDelayMs(1, DEFAULT_RESEND_CONFIG)),
    );

    const due: Array<{
      id: string;
      tenantId: string;
      provider_profile_id: string;
      attempt_count: number;
      correlation_id: string | null;
      state: string;
      event_code: string;
    }> = await this.dataSource.query(
      `SELECT m.id, m."tenantId", m.provider_profile_id, m.attempt_count, m.correlation_id, m.state, m.event_code
           FROM nphies_messages m
          WHERE m.direction = 'OUTBOUND'
            AND ( (m.state = 'OUTCOME_UNKNOWN' AND m.next_attempt_at IS NOT NULL AND m.next_attempt_at <= $1)
               OR (m.state = 'READY' AND EXISTS (
                     SELECT 1 FROM nphies_message_events e
                      WHERE e.message_id = m.id AND e."tenantId" = m."tenantId" AND e.reason_code = ANY($2)
                        AND e.event_at = (SELECT max(event_at) FROM nphies_message_events x WHERE x.message_id = m.id AND x."tenantId" = m."tenantId"))) )
          ORDER BY m.updated_at ASC
          LIMIT $3`,
      [now, HELD_REASONS, batch],
    );

    const slot = Math.floor(now.getTime() / SWEEP_SLOT_MS);
    for (const row of due) {
      if (opts.keepAlive && !(await opts.keepAlive())) {
        report.lockLost = true;
        break;
      }
      // Budget recheck BEFORE the guard and before any enqueue: 1 initial attempt + maxResends resends have been made.
      // Such a row is never sent again. If the policy says the message is finished, it becomes STALLED (terminal);
      // otherwise (a kind with a later poll or status step) it is left as it is for that worker.
      if (
        row.state === 'OUTCOME_UNKNOWN' &&
        row.attempt_count > this.resendConfig.maxResends
      ) {
        const next = decideAfterUnknown(
          kindOfEvent(row.event_code),
          {
            resendsDone: Math.max(0, row.attempt_count - 1),
            focusedPollDone: false,
            statusCheckDone: false,
            messageAgeSeconds: 0,
          },
          this.resendConfig,
        );
        if (
          next.action === 'STALLED' &&
          (await this.ledger.markStalled(row.tenantId, row.id, next.reason))
        ) {
          report.stalledBudgetSpent += 1;
        }
        continue;
      }
      const decision = await this.guard.check(
        row.tenantId,
        row.provider_profile_id,
        now,
      );
      if (!decision.allowed) {
        report.heldStillBlocked += 1;
        continue;
      }
      const res: any[] = await this.dataSource.query(
        `INSERT INTO outbox_jobs (queue, job_name, dedupe_key, payload)
         VALUES ($1, $2, $3, $4) ON CONFLICT (dedupe_key) DO NOTHING RETURNING id`,
        [
          QUEUE.NPHIES_OUTBOUND,
          JOB.NPHIES_TRANSMIT,
          `nphies-tx-${row.id}-${row.attempt_count + 1}-s${slot}`,
          JSON.stringify({
            tenantId: row.tenantId,
            messageId: row.id,
            correlationId: row.correlation_id ?? row.id,
          }),
        ],
      );
      if (res.length > 0) report.enqueued += 1;
    }

    report.credentialsWiped = await this.credentials.wipeRetired(now);
    this.logger.log(JSON.stringify(report));
    return report;
  }
}
