import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Spec 022, task T075 (data-model.md §10, contracts/attribution.md) — campaign tracking links and
 * booking attribution.
 *
 *   tracking_links        a clinic's trackable link to its page, a doctor or a service
 *   attribution_visits    one row per landing from a link or utm tags (no IP, no name, no phone)
 *   booking_attributions  the visit that led to an appointment (one per appointment)
 *
 * No personal data: a visit carries a daily-rotating visitor hash and a relative landing path.
 * Whether the visit became a completed booking is derived from `appointments.status` when a report
 * is read, never stored. Additive and idempotent; `down()` drops the three tables.
 */
export class Attribution1730191100000 implements MigrationInterface {
  name = 'Attribution1730191100000';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(`
      CREATE TABLE IF NOT EXISTS "tracking_links" (
        "id" uuid NOT NULL DEFAULT uuid_generate_v4(),
        "tenant_id" uuid NOT NULL,
        "code" varchar(10) NOT NULL,
        "target_type" varchar(10) NOT NULL,
        "staff_profile_id" uuid,
        "service_id" uuid,
        "utm_source" varchar(64) NOT NULL,
        "utm_medium" varchar(64) NOT NULL,
        "utm_campaign" varchar(100) NOT NULL,
        "utm_content" varchar(100),
        "is_active" boolean NOT NULL DEFAULT true,
        "created_by" uuid,
        "created_at" timestamptz NOT NULL DEFAULT now(),
        "updated_at" timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT "PK_tracking_links" PRIMARY KEY ("id"),
        CONSTRAINT "UQ_tracking_links_code" UNIQUE ("code"),
        CONSTRAINT "FK_tracking_links_tenant" FOREIGN KEY ("tenant_id")
          REFERENCES "tenants" ("id") ON DELETE CASCADE,
        CONSTRAINT "FK_tracking_links_staff" FOREIGN KEY ("staff_profile_id")
          REFERENCES "staff_profiles" ("id") ON DELETE CASCADE,
        CONSTRAINT "FK_tracking_links_service" FOREIGN KEY ("service_id")
          REFERENCES "services" ("id") ON DELETE CASCADE,
        CONSTRAINT "CHK_tracking_links_target" CHECK (
          ("target_type" = 'CLINIC' AND "staff_profile_id" IS NULL AND "service_id" IS NULL)
          OR ("target_type" = 'DOCTOR' AND "staff_profile_id" IS NOT NULL AND "service_id" IS NULL)
          OR ("target_type" = 'SERVICE' AND "service_id" IS NOT NULL AND "staff_profile_id" IS NULL)
        )
      )
    `);
    await q.query(
      `CREATE INDEX IF NOT EXISTS "IDX_tracking_links_tenant" ON "tracking_links" ("tenant_id", "created_at")`,
    );

    await q.query(`
      CREATE TABLE IF NOT EXISTS "attribution_visits" (
        "id" uuid NOT NULL DEFAULT uuid_generate_v4(),
        "link_id" uuid,
        "tenant_id" uuid,
        "utm_source" varchar(64),
        "utm_medium" varchar(64),
        "utm_campaign" varchar(100),
        "utm_content" varchar(100),
        "landing_path" varchar(300) NOT NULL,
        "visitor_hash" varchar(64) NOT NULL,
        "visited_at" timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT "PK_attribution_visits" PRIMARY KEY ("id"),
        CONSTRAINT "FK_attribution_visits_link" FOREIGN KEY ("link_id")
          REFERENCES "tracking_links" ("id") ON DELETE SET NULL,
        CONSTRAINT "FK_attribution_visits_tenant" FOREIGN KEY ("tenant_id")
          REFERENCES "tenants" ("id") ON DELETE CASCADE
      )
    `);
    await q.query(
      `CREATE INDEX IF NOT EXISTS "IDX_attribution_visits_tenant" ON "attribution_visits" ("tenant_id", "visited_at")`,
    );
    await q.query(
      `CREATE INDEX IF NOT EXISTS "IDX_attribution_visits_visited" ON "attribution_visits" ("visited_at")`,
    );
    await q.query(
      `CREATE INDEX IF NOT EXISTS "IDX_attribution_visits_link" ON "attribution_visits" ("link_id") WHERE "link_id" IS NOT NULL`,
    );

    await q.query(`
      CREATE TABLE IF NOT EXISTS "booking_attributions" (
        "id" uuid NOT NULL DEFAULT uuid_generate_v4(),
        "appointment_id" uuid NOT NULL,
        "tenant_id" uuid NOT NULL,
        "link_id" uuid,
        "utm_source" varchar(64),
        "utm_medium" varchar(64),
        "utm_campaign" varchar(100),
        "utm_content" varchar(100),
        "landing_path" varchar(300) NOT NULL,
        "booking_surface" varchar(16) NOT NULL,
        "first_visit_at" timestamptz NOT NULL,
        "created_at" timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT "PK_booking_attributions" PRIMARY KEY ("id"),
        CONSTRAINT "UQ_booking_attributions_appointment" UNIQUE ("appointment_id"),
        CONSTRAINT "FK_booking_attributions_appointment" FOREIGN KEY ("appointment_id")
          REFERENCES "appointments" ("id") ON DELETE CASCADE,
        CONSTRAINT "FK_booking_attributions_tenant" FOREIGN KEY ("tenant_id")
          REFERENCES "tenants" ("id") ON DELETE CASCADE,
        CONSTRAINT "FK_booking_attributions_link" FOREIGN KEY ("link_id")
          REFERENCES "tracking_links" ("id") ON DELETE SET NULL,
        CONSTRAINT "CHK_booking_attributions_surface" CHECK ("booking_surface" IN ('PATIENT', 'PUBLIC'))
      )
    `);
    await q.query(
      `CREATE INDEX IF NOT EXISTS "IDX_booking_attributions_tenant" ON "booking_attributions" ("tenant_id", "created_at")`,
    );
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query(`DROP TABLE IF EXISTS "booking_attributions"`);
    await q.query(`DROP TABLE IF EXISTS "attribution_visits"`);
    await q.query(`DROP TABLE IF EXISTS "tracking_links"`);
  }
}
