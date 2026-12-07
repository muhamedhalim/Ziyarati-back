import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * WhatsApp journey audit, gap 8 — `visit_feedback`: the quick-reply answer a patient tapped on a
 * post-visit review-request message (Excellent / Good / Needs improvement). Private to the clinic,
 * one row per appointment, separate from `customer_reviews` (never public, never stars).
 *
 * Additive and idempotent; `down()` drops the table.
 */
export class VisitFeedback1730191200000 implements MigrationInterface {
  name = 'VisitFeedback1730191200000';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(`
      CREATE TABLE IF NOT EXISTS "visit_feedback" (
        "id" uuid NOT NULL DEFAULT uuid_generate_v4(),
        "tenant_id" uuid NOT NULL,
        "appointment_id" uuid NOT NULL,
        "customer_id" uuid,
        "scheduled_notification_id" uuid,
        "answer" varchar(20) NOT NULL,
        "answer_text" varchar(100) NOT NULL,
        "wa_message_id" varchar(255),
        "created_at" timestamptz NOT NULL DEFAULT now(),
        "updated_at" timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT "PK_visit_feedback" PRIMARY KEY ("id"),
        CONSTRAINT "UQ_visit_feedback_appointment" UNIQUE ("tenant_id", "appointment_id"),
        CONSTRAINT "CHK_visit_feedback_answer"
          CHECK ("answer" IN ('EXCELLENT', 'GOOD', 'NEEDS_IMPROVEMENT', 'OTHER')),
        CONSTRAINT "FK_visit_feedback_tenant" FOREIGN KEY ("tenant_id")
          REFERENCES "tenants" ("id") ON DELETE CASCADE,
        CONSTRAINT "FK_visit_feedback_appointment" FOREIGN KEY ("appointment_id")
          REFERENCES "appointments" ("id") ON DELETE CASCADE,
        CONSTRAINT "FK_visit_feedback_customer" FOREIGN KEY ("customer_id")
          REFERENCES "customers" ("id") ON DELETE SET NULL,
        CONSTRAINT "FK_visit_feedback_notification" FOREIGN KEY ("scheduled_notification_id")
          REFERENCES "scheduled_notifications" ("id") ON DELETE SET NULL
      )
    `);
    await q.query(
      `CREATE INDEX IF NOT EXISTS "IDX_visit_feedback_tenant" ON "visit_feedback" ("tenant_id", "created_at")`,
    );
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query(`DROP TABLE IF EXISTS "visit_feedback"`);
  }
}
