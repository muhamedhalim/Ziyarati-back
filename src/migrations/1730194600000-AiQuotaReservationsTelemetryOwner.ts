import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Two follow-ups to `1730194500000-AiCostEntryCostOwner`.
 *
 * 1. `ai_quota_reservations`: a durable record of every AI-token reservation.
 *
 *    An AI turn reserves an estimate (default 1500 tokens) on the plan meter
 *    BEFORE it calls the provider, and settles it to the provider-reported total
 *    afterwards. Knowledge indexing does the same with an embedding estimate.
 *    The reservation lived only in the process's memory, so a turn whose
 *    process died (deploy, OOM, lost worker) between the two steps left the
 *    estimate on the clinic's meter for the rest of the month.
 *
 *    The row is written in the SAME transaction as the meter increment, so a
 *    reservation either exists on both or on neither. `charged_units` is what
 *    the reservation currently holds on the meter. Every settlement locks the
 *    row and moves the meter by `actual - charged_units`, then stores `actual`,
 *    so settling twice, or a recovery sweep racing a late turn, can never charge
 *    or release the same tokens twice. The recovery sweep
 *    (`ai.quotaReservationRecovery`) settles rows left RESERVED by dead turns to
 *    what the cost ledger shows the provider actually billed.
 *
 * 2. `ai_execution_metrics.cost_owner`: the same CLINIC / PLATFORM split the cost
 *    ledger has, so booking-assistant turns (paid by ZiyaraTech) stop reading as
 *    the chosen clinic's telemetry. `tenantId` is unchanged: it still names the
 *    clinic the visitor picked, exactly like the ledger's `tenant_id`.
 *
 *    Backfill: additive, it fills only the NEW column and changes no existing
 *    value. A metric row is PLATFORM when its tenant is the guest-discovery system
 *    tenant or its AI conversation lives in that tenant, the same rule the cost
 *    ledger backfill used. Billing never reads this table.
 */
export class AiQuotaReservationsTelemetryOwner1730194600000 implements MigrationInterface {
  public async up(q: QueryRunner): Promise<void> {
    await q.query(`CREATE TABLE IF NOT EXISTS ai_quota_reservations (
      id uuid PRIMARY KEY,
      tenant_id uuid NOT NULL REFERENCES tenants(id),
      ledger_tenant_id uuid NOT NULL,
      operation_key varchar(200) NOT NULL,
      kind varchar(16) NOT NULL,
      period_month varchar(7) NOT NULL,
      funded_by varchar(8) NOT NULL,
      reserved_units bigint NOT NULL,
      charged_units bigint NOT NULL,
      status varchar(16) NOT NULL DEFAULT 'RESERVED',
      settled_by varchar(16),
      actual_tokens bigint,
      outcome_unknown boolean NOT NULL DEFAULT false,
      created_at timestamptz NOT NULL DEFAULT now(),
      settled_at timestamptz,
      CONSTRAINT chk_ai_quota_reservation_kind CHECK (kind IN ('CHAT', 'EMBEDDING')),
      CONSTRAINT chk_ai_quota_reservation_status CHECK (status IN ('RESERVED', 'RECOVERED', 'SETTLED')),
      CONSTRAINT chk_ai_quota_reservation_funded CHECK (funded_by IN ('plan', 'credit', 'none')),
      CONSTRAINT chk_ai_quota_reservation_units CHECK (reserved_units >= 0 AND charged_units >= 0)
    )`);
    // The recovery sweep's scan: only unsettled rows, oldest first.
    await q.query(
      `CREATE INDEX IF NOT EXISTS idx_ai_quota_reservation_open ON ai_quota_reservations (created_at) WHERE status = 'RESERVED'`,
    );
    // Attempt windows: the reservations of one operation key, in order.
    await q.query(
      `CREATE INDEX IF NOT EXISTS idx_ai_quota_reservation_key ON ai_quota_reservations (tenant_id, operation_key, created_at)`,
    );

    await q.query(
      `ALTER TABLE ai_execution_metrics ADD COLUMN IF NOT EXISTS cost_owner varchar(16) NOT NULL DEFAULT 'CLINIC'`,
    );
    await q.query(
      `UPDATE ai_execution_metrics m
          SET cost_owner = 'PLATFORM'
        WHERE m.cost_owner = 'CLINIC'
          AND (
                m."tenantId" IN (SELECT id FROM tenants WHERE slug = '__guest_discovery__')
             OR m.ai_conversation_id IN (
                  SELECT c.id FROM ai_conversations c
                    JOIN tenants t ON t.id = c."tenantId"
                   WHERE t.slug = '__guest_discovery__')
          )`,
    );
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query(
      `ALTER TABLE ai_execution_metrics DROP COLUMN IF EXISTS cost_owner`,
    );
    await q.query(`DROP TABLE IF EXISTS ai_quota_reservations`);
  }
}
