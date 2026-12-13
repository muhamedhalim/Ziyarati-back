import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Who PAYS for each AI provider call: the clinic or ZiyaraTech.
 *
 * `ai_cost_entries` is the per-provider-call ledger, written with the provider's
 * own reported usage and idempotent per operation key. It is now the single source
 * every AI usage screen reads. Before this migration it could not tell a
 * clinic-paid call from a platform-paid one:
 *
 *  - F-20 moved every guest (public booking assistant) turn's cost, usage and
 *    metric rows onto the clinic the visitor picked, so platform-paid booking
 *    usage showed up as that clinic's AI consumption, even though it was never
 *    charged to the clinic's plan.
 *  - The super-admin "AI upgrade estimate" is recorded under the clinic it
 *    prices, but the platform pays for it.
 *
 * `cost_owner` makes that explicit. CLINIC rows count toward the clinic's plan
 * allowance and appear on the clinic's screens; PLATFORM rows never do.
 *
 * `usage_estimated` marks the rare row whose token counts came from the
 * server-side estimator because the provider reported no usage (a stream that
 * ended without its usage chunk). The plan meter is charged that estimate, so the
 * ledger records it too. Otherwise the two would disagree for exactly those turns.
 *
 * Backfill. It is additive: it fills the NEW column and never changes an existing
 * value. Rows are PLATFORM when:
 *   1. their tenant is the guest-discovery system tenant (anonymous turns before a
 *      clinic was chosen, guest memory, …);
 *   2. their conversation lives in the guest-discovery tenant (guest turns and
 *      their retrieval embeddings that F-20 re-attributed to the chosen clinic);
 *   3. they are the platform's own billing-upgrade AI estimate.
 * Everything else stays CLINIC, which is what the plan meter charged.
 *
 * The monthly roll-ups (`ai_usage_logs`, `ai_cost_logs`) are NOT rewritten: they
 * are no longer read by any screen, and changing historical aggregates in place
 * would destroy the record of what was displayed before.
 */
export class AiCostEntryCostOwner1730194500000 implements MigrationInterface {
  public async up(q: QueryRunner): Promise<void> {
    await q.query(
      `ALTER TABLE ai_cost_entries ADD COLUMN IF NOT EXISTS cost_owner varchar(16) NOT NULL DEFAULT 'CLINIC'`,
    );
    await q.query(
      `ALTER TABLE ai_cost_entries ADD COLUMN IF NOT EXISTS usage_estimated boolean NOT NULL DEFAULT false`,
    );
    await q.query(`DO $$ BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_ai_cost_entries_cost_owner') THEN
        ALTER TABLE ai_cost_entries ADD CONSTRAINT chk_ai_cost_entries_cost_owner
          CHECK (cost_owner IN ('CLINIC', 'PLATFORM'));
      END IF;
    END $$`);

    await q.query(
      `UPDATE ai_cost_entries e
          SET cost_owner = 'PLATFORM'
        WHERE e.cost_owner = 'CLINIC'
          AND (
                e.tenant_id IN (SELECT id FROM tenants WHERE slug = '__guest_discovery__')
             OR e.ai_conversation_id IN (
                  SELECT c.id FROM ai_conversations c
                    JOIN tenants t ON t.id = c."tenantId"
                   WHERE t.slug = '__guest_discovery__')
             OR e.feature = 'billing_upgrade_estimate'
          )`,
    );

    // Platform-wide reads filter by owner and time; per-clinic reads already use
    // idx_ai_cost_attribution (tenant_id, feature, channel, created_at).
    await q.query(
      `CREATE INDEX IF NOT EXISTS idx_ai_cost_owner_created ON ai_cost_entries (cost_owner, created_at)`,
    );
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query(`DROP INDEX IF EXISTS idx_ai_cost_owner_created`);
    await q.query(
      `ALTER TABLE ai_cost_entries DROP CONSTRAINT IF EXISTS chk_ai_cost_entries_cost_owner`,
    );
    await q.query(
      `ALTER TABLE ai_cost_entries DROP COLUMN IF EXISTS usage_estimated`,
    );
    await q.query(
      `ALTER TABLE ai_cost_entries DROP COLUMN IF EXISTS cost_owner`,
    );
  }
}
