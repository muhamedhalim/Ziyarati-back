import { Injectable } from '@nestjs/common';
import { DataSource } from 'typeorm';

import { QueueService } from '../../queue/queue.service';
import { ReapSummary } from './refund-recovery.service';
import { countPeriodDrift } from './finance-period-drift';
import { CAPTURED_PAYMENT_STATUSES_SQL } from './payment-status-sql';

const REAPER_HEARTBEAT_KEY = 'payments:reaper:heartbeat';

export interface FinancialMetrics {
  pendingRefunds: { count: number; maxAgeSeconds: number };
  openClawbacks: { count: number; maxAgeSeconds: number };
  negativeSettlements: { count: number };
  /** Spec 018 (T064): treasury health, each figure one aggregate across tenants. */
  treasury: {
    /** Age of the oldest captured gateway payment still waiting for its payout. */
    clearingOldestAgeSeconds: number;
    /** Age of the oldest PROPOSED manual adjustment. */
    adjustmentsProposedOldestAgeSeconds: number;
    /** Calculated clearing openings awaiting the Owner's decision (month close is blocked while any is pending). */
    clearingOpeningPendingCount: number;
    /** Approvals made by the originator themselves in the last 30 days (OD-16). */
    selfApprovals30d: number;
  };
  /**
   * Spec 018 (T113): `finance_period_drift` — closed months (the latest 3 per tenant,
   * sampled, run-time bounded) whose live recomputation differs from the snapshot.
   * Any value above 0 means a write reached a closed month.
   */
  period: { drift: number; checked: number };
  /** Last reaper run summary + when it ran (worker liveness). null = never seen. */
  reaper: { lastRunAt: string; summary: ReapSummary } | null;
  /** Seconds since the last reaper heartbeat; null when absent. Stale ⇒ worker down. */
  workerHeartbeatAgeSeconds: number | null;
  collectedAt: string;
}

/**
 * H4 — financial observability. DB-derived gauges are queried live (work from any
 * process); the reaper's run counters + liveness come from a shared-Redis
 * heartbeat the worker writes each sweep. Designed to be scraped by ops/alerting:
 *   - pendingRefunds.maxAgeSeconds > hardFail        → stuck refunds
 *   - openClawbacks.maxAgeSeconds > threshold        → unrecovered clawbacks (H2)
 *   - negativeSettlements.count > 0                  → merchant-owes-back batches
 *   - workerHeartbeatAgeSeconds > 2× reaper interval → worker/Redis down (M5)
 */
@Injectable()
export class FinancialMetricsService {
  constructor(
    private readonly dataSource: DataSource,
    private readonly queue: QueueService,
  ) {}

  async collect(): Promise<FinancialMetrics> {
    const pr = await this.dataSource.query(
      `SELECT count(*)::int AS c,
              COALESCE(CEIL(EXTRACT(EPOCH FROM now() - min(created_at))), 0)::int AS max_age
         FROM refunds WHERE status = 'PENDING'`,
    );
    const cb = await this.dataSource.query(
      `SELECT count(*)::int AS c,
              COALESCE(CEIL(EXTRACT(EPOCH FROM now() - min(created_at))), 0)::int AS max_age
         FROM settlement_adjustments WHERE status = 'OPEN'`,
    );
    const ns = await this.dataSource.query(
      `SELECT count(*)::int AS c FROM settlements WHERE net_amount < 0`,
    );

    const tr = await this.dataSource.query(
      `SELECT
         (SELECT COALESCE(CEIL(EXTRACT(EPOCH FROM now() - MIN(p.paid_at))), 0)::int
            FROM payments p
           WHERE p.gateway <> 'counter' AND p.purpose IN ('BOOKING', 'MANUAL')
             AND p.status IN (${CAPTURED_PAYMENT_STATUSES_SQL})
             AND p.deleted_at IS NULL AND p.paid_at IS NOT NULL
             AND NOT EXISTS (SELECT 1 FROM settlement_items si
                               JOIN settlements st ON st.id = si.settlement_id
                              WHERE si.payment_id = p.id AND st.status::text = 'PAID')) AS clearing_age,
         (SELECT COALESCE(CEIL(EXTRACT(EPOCH FROM now() - MIN(created_at))), 0)::int
            FROM treasury_adjustments WHERE status = 'PROPOSED' AND source = 'MANUAL') AS adjustment_age,
         (SELECT count(*)::int FROM treasury_adjustments
           WHERE source = 'CLEARING_OPENING' AND status = 'PROPOSED') AS opening_pending,
         (SELECT count(*)::int FROM finance_state_transitions
           WHERE self_approval = true AND created_at > now() - interval '30 days') AS self_approvals`,
    );

    const drift = await countPeriodDrift(this.dataSource).catch(() => ({
      checked: 0,
      drifted: 0,
    }));

    let reaper: FinancialMetrics['reaper'] = null;
    let workerHeartbeatAgeSeconds: number | null = null;
    const hb = await this.queue.kvGet(REAPER_HEARTBEAT_KEY).catch(() => null);
    if (hb) {
      try {
        const parsed = JSON.parse(hb) as { at: string; summary: ReapSummary };
        reaper = { lastRunAt: parsed.at, summary: parsed.summary };
        workerHeartbeatAgeSeconds = Math.round(
          (Date.now() - new Date(parsed.at).getTime()) / 1000,
        );
      } catch {
        /* malformed heartbeat → treat as absent */
      }
    }

    return {
      pendingRefunds: { count: pr[0].c, maxAgeSeconds: pr[0].max_age },
      openClawbacks: { count: cb[0].c, maxAgeSeconds: cb[0].max_age },
      negativeSettlements: { count: ns[0].c },
      treasury: {
        clearingOldestAgeSeconds: tr[0].clearing_age,
        adjustmentsProposedOldestAgeSeconds: tr[0].adjustment_age,
        clearingOpeningPendingCount: tr[0].opening_pending,
        selfApprovals30d: tr[0].self_approvals,
      },
      period: { drift: drift.drifted, checked: drift.checked },
      reaper,
      workerHeartbeatAgeSeconds,
      collectedAt: new Date().toISOString(),
    };
  }

  /** Called by the worker after each reaper sweep — doubles as a liveness beat. */
  async recordReaperHeartbeat(summary: ReapSummary): Promise<void> {
    await this.queue
      .kvSet(
        REAPER_HEARTBEAT_KEY,
        JSON.stringify({ at: new Date().toISOString(), summary }),
        3600,
      )
      .catch(() => undefined);
  }
}
