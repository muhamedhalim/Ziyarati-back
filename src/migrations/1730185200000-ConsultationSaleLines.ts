import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Financial Management — slice 2 (spec 018, data-model §2.2, research R5, task
 * T020): `consultation_sale_lines`, the stored per-service allocation of a
 * completed visit's sale.
 *
 * WHY. Service-level sales, discounts and (slice 6) doctor compensation need
 * ONE stored allocation of the visit amount over its service lines. Recomputing
 * it inside every query would duplicate the rule (constitution LXXVI). The
 * allocation itself is the pure `allocateVisitLines`; this table only stores
 * it. Written by `recordSaleForCompletedVisit` in the same transaction as the
 * sale, and backfilled for history by `scripts/backfill-sale-lines.ts`.
 *
 * INTEGRITY.
 *  - UNIQUE ("tenantId","appointmentServiceId"): a line is recorded at most
 *    once, even when a completion is replayed (writer uses ON CONFLICT DO
 *    NOTHING against it).
 *  - `appointmentServiceId` is deliberately NOT a foreign key: history must
 *    survive the removal of a service line from a booking (R5 backfill keeps
 *    soft-deleted lines), exactly like `consultation_sales.staff_id`.
 *  - CHECK amounts >= 0. Σ lines = sale amount is enforced by the writer
 *    (`allocateLargestRemainder`) and asserted by the real-data oracle, not by
 *    a deferred trigger, to keep visit completion cheap.
 *  - IMMUTABLE: UPDATE is always refused; a direct DELETE is refused too. A
 *    line goes away ONLY together with its sale (FK ON DELETE CASCADE) — the
 *    operator rollback of a sale backfill and the test cleanups already delete
 *    sales, and must keep working. When the parent sale still exists, the
 *    delete is a tampering attempt and is rejected.
 *
 * Idempotent. `down()` drops the table, which holds nothing that cannot be
 * rebuilt from `appointment_services` by the backfill script.
 */
export class ConsultationSaleLines1730185200000 implements MigrationInterface {
  name = 'ConsultationSaleLines1730185200000';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(`
      CREATE TABLE IF NOT EXISTS "consultation_sale_lines" (
        "id" uuid NOT NULL DEFAULT uuid_generate_v4(),
        "tenantId" uuid NOT NULL,
        "saleId" uuid NOT NULL,
        "appointmentServiceId" uuid NULL,
        "serviceId" uuid NULL,
        "original_amount" numeric(14,2) NOT NULL,
        "amount" numeric(14,2) NOT NULL,
        "currency" char(3) NOT NULL,
        "created_at" timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT "PK_consultation_sale_lines" PRIMARY KEY ("id"),
        CONSTRAINT "CHK_consultation_sale_lines_amounts"
          CHECK ("original_amount" >= 0 AND "amount" >= 0),
        CONSTRAINT "FK_consultation_sale_lines_tenant" FOREIGN KEY ("tenantId")
          REFERENCES "tenants"("id") ON DELETE RESTRICT,
        CONSTRAINT "FK_consultation_sale_lines_sale" FOREIGN KEY ("saleId")
          REFERENCES "consultation_sales"("id") ON DELETE CASCADE
      )
    `);
    // A NULL appointmentServiceId is the "no line rows left" backfill line (R5),
    // so uniqueness only applies when the service line is known.
    await q.query(`
      CREATE UNIQUE INDEX IF NOT EXISTS "UQ_consultation_sale_lines_service"
        ON "consultation_sale_lines" ("tenantId", "appointmentServiceId")
        WHERE "appointmentServiceId" IS NOT NULL
    `);
    await q.query(`
      CREATE INDEX IF NOT EXISTS "IDX_consultation_sale_lines_sale"
        ON "consultation_sale_lines" ("tenantId", "saleId")
    `);

    await q.query(`
      CREATE OR REPLACE FUNCTION trg_consultation_sale_lines_guard() RETURNS trigger AS $func$
      BEGIN
        IF TG_OP = 'UPDATE' THEN
          RAISE EXCEPTION 'consultation_sale_lines is immutable: UPDATE is not permitted';
        END IF;
        -- DELETE: allowed only as the cascade of deleting the sale itself.
        IF EXISTS (SELECT 1 FROM "consultation_sales" WHERE "id" = OLD."saleId") THEN
          RAISE EXCEPTION 'consultation_sale_lines is immutable: DELETE is not permitted';
        END IF;
        RETURN OLD;
      END;
      $func$ LANGUAGE plpgsql
    `);
    await q.query(
      `DROP TRIGGER IF EXISTS consultation_sale_lines_guard ON "consultation_sale_lines"`,
    );
    await q.query(`
      CREATE TRIGGER consultation_sale_lines_guard
      BEFORE UPDATE OR DELETE ON "consultation_sale_lines"
      FOR EACH ROW EXECUTE FUNCTION trg_consultation_sale_lines_guard()
    `);
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query(
      `DROP TRIGGER IF EXISTS consultation_sale_lines_guard ON "consultation_sale_lines"`,
    );
    await q.query(`DROP TABLE IF EXISTS "consultation_sale_lines"`);
    await q.query(`DROP FUNCTION IF EXISTS trg_consultation_sale_lines_guard()`);
  }
}
