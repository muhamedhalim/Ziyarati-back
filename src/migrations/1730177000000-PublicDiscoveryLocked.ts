import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * `public_discovery_locked` - the clinics that currently have NO operational platform access, as a
 * read model for the anonymous discovery / booking queries (subscription audit 2026-11-11, SUB-18).
 *
 * A clinic whose trial ended or whose subscription lapsed is LOCKED: it must not be offered to
 * patients (search, listings, booking, the AI assistants), because they could pick it and then fail
 * at confirmation. The decision itself lives in `AccessControlService` (billing mode, admin grant,
 * trial, subscription, grace) and must not be re-implemented in SQL, where it would drift. This table
 * holds its answer so the dozens of public SQL queries can exclude those clinics cheaply and with
 * correct pagination: a row present = the clinic is locked.
 *
 * It is a DENY list on purpose. An empty table means "nothing is locked" - which is exactly what
 * FREE billing mode means - so deploying this changes nothing in production while it is FREE, a
 * newly approved clinic is visible at once (it starts with a trial), and a refresh that fails can only
 * leave a locked clinic listed (every downstream write is still refused by the access checks), never
 * hide the paying ones.
 *
 * Maintained by `PublicDiscoveryAccessService` (re-derived from the real decision every ~30 s and
 * whenever an access decision is invalidated; a clinic's own page and the booking lookups also
 * re-check the decision directly, so direct access to a locked clinic never waits on this table).
 * ADDITIVE: a new, empty table; nothing existing is altered.
 */
export class PublicDiscoveryLocked1730177000000 implements MigrationInterface {
  name = 'PublicDiscoveryLocked1730177000000';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(`
      CREATE TABLE IF NOT EXISTS "public_discovery_locked" (
        "tenant_id" uuid NOT NULL,
        "computed_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
        CONSTRAINT "PK_public_discovery_locked" PRIMARY KEY ("tenant_id"),
        CONSTRAINT "FK_public_discovery_locked_tenant" FOREIGN KEY ("tenant_id")
          REFERENCES "tenants"("id") ON DELETE CASCADE
      )
    `);
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query(`DROP TABLE IF EXISTS "public_discovery_locked"`);
  }
}
