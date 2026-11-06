import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Backend for the reworked "Booking & Operations" review-request setting.
 *
 * `tenant_settings.feedback_delay_minutes` (a single delay) is replaced by
 * `review_request_delay_minutes`, a Postgres integer array holding any subset
 * of {30, 60, 120} — the clinic may select 30 min / 1 h / 2 h after the
 * consultation ends, independently, each firing its own WhatsApp request
 * (enforced by `ReviewRequestListener` + `UpdateTenantSettingsDto`, not by a
 * DB constraint, to keep this additive and cheap to extend later).
 * Additive, `NOT NULL DEFAULT '{}'` (= "no automatic review request"), so no
 * existing clinic's behavior changes until an owner opts in.
 *
 * `appointments.completed_at` is added so the delay has an actual anchor —
 * the moment the consultation ENDED — instead of `created_at`. Nullable:
 * only set once, when an appointment transitions to COMPLETED
 * (`AppointmentsService.changeStatus`); never populated for appointments
 * that never reach that status.
 *
 * `feedback_delay_minutes`, `cancellation_hours`, `default_language` and
 * `enforce_staff_working_hours` on `tenant_settings` are LEFT IN PLACE —
 * all four are dead storage (no scheduling/booking/messaging code reads
 * them; see the entity docstrings) and the table's own house rule (R-DB6,
 * `TenantSettingEnforceWorkingHours1730042000000`) is that additive columns
 * are never dropped, only retired from use.
 */
export class ReviewRequestDelaySettings1730058000000 implements MigrationInterface {
  name = 'ReviewRequestDelaySettings1730058000000';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(`
      DO $$
      BEGIN
        IF NOT EXISTS (
          SELECT 1 FROM information_schema.columns
          WHERE table_name = 'tenant_settings'
            AND column_name = 'review_request_delay_minutes'
        ) THEN
          ALTER TABLE "tenant_settings"
            ADD COLUMN "review_request_delay_minutes" integer[] NOT NULL DEFAULT '{}';
        END IF;
      END $$;
    `);
    await q.query(
      `ALTER TABLE "appointments" ADD COLUMN IF NOT EXISTS "completed_at" timestamptz NULL`,
    );
  }

  /**
   * R-DB6: additive columns are never dropped on rollback — only their use
   * ceases. Dropping `review_request_delay_minutes` would discard every
   * clinic's selection, and `completed_at` would discard the real end-time
   * anchor for already-scheduled review requests.
   */
  public async down(): Promise<void> {
    // Deliberately does not drop either column — see docstring.
  }
}
