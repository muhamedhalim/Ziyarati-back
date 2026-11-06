import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Map-picked branch location: `branches.latitude / longitude / district /
 * postal_code / country_code`.
 *
 * WHY. A branch's location was a free-text `address` plus a `city_id` - no
 * coordinates, no district, no country. The branch form now lets the owner
 * pick the spot on a map and reverse-geocodes it, so the picked point and the
 * structured address pieces need somewhere to live.
 *
 * ADDITIVE and NULLABLE. Existing branches keep every value they have and
 * simply have no coordinates (NULL) until an owner picks a spot. Nothing is
 * dropped, altered or backfilled.
 *
 * PRECISION. `numeric(10,7)`: 7 decimals is about 1 cm, far finer than any
 * geocoder returns, and the integer part fits +/-180 with room to spare.
 *
 * INTEGRITY. CHECK constraints keep coordinates physically valid and paired
 * (both set or both NULL) even if a future writer bypasses the DTO:
 *  - latitude  between -90 and 90
 *  - longitude between -180 and 180
 *  - a lone latitude or longitude is never stored
 * Each constraint is added inside a guard so the migration is idempotent.
 * (TypeORM `synchronize` ignores CHECKs; the migration-built database is the
 * one that carries them.)
 *
 * Idempotent: `IF NOT EXISTS` on columns, guarded constraints. `down()` drops
 * only what this migration added.
 */
export class BranchMapLocation1730148000000 implements MigrationInterface {
  name = 'BranchMapLocation1730148000000';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(
      `ALTER TABLE "branches" ADD COLUMN IF NOT EXISTS "latitude" numeric(10,7) NULL`,
    );
    await q.query(
      `ALTER TABLE "branches" ADD COLUMN IF NOT EXISTS "longitude" numeric(10,7) NULL`,
    );
    await q.query(
      `ALTER TABLE "branches" ADD COLUMN IF NOT EXISTS "district" character varying(150) NULL`,
    );
    await q.query(
      `ALTER TABLE "branches" ADD COLUMN IF NOT EXISTS "postal_code" character varying(20) NULL`,
    );
    await q.query(
      `ALTER TABLE "branches" ADD COLUMN IF NOT EXISTS "country_code" character varying(2) NULL`,
    );

    await this.addCheck(
      q,
      'CHK_branches_latitude_range',
      `"latitude" IS NULL OR ("latitude" >= -90 AND "latitude" <= 90)`,
    );
    await this.addCheck(
      q,
      'CHK_branches_longitude_range',
      `"longitude" IS NULL OR ("longitude" >= -180 AND "longitude" <= 180)`,
    );
    await this.addCheck(
      q,
      'CHK_branches_coordinates_paired',
      `("latitude" IS NULL) = ("longitude" IS NULL)`,
    );
  }

  public async down(q: QueryRunner): Promise<void> {
    for (const name of [
      'CHK_branches_coordinates_paired',
      'CHK_branches_longitude_range',
      'CHK_branches_latitude_range',
    ]) {
      await q.query(
        `ALTER TABLE "branches" DROP CONSTRAINT IF EXISTS "${name}"`,
      );
    }
    for (const col of [
      'country_code',
      'postal_code',
      'district',
      'longitude',
      'latitude',
    ]) {
      await q.query(`ALTER TABLE "branches" DROP COLUMN IF EXISTS "${col}"`);
    }
  }

  /** Adds a CHECK only when a constraint of that name is not already there. */
  private async addCheck(
    q: QueryRunner,
    name: string,
    expression: string,
  ): Promise<void> {
    await q.query(`
      DO $$
      BEGIN
        IF NOT EXISTS (
          SELECT 1 FROM pg_constraint
           WHERE conname = '${name}'
             AND conrelid = 'branches'::regclass
        ) THEN
          ALTER TABLE "branches" ADD CONSTRAINT "${name}" CHECK (${expression});
        END IF;
      END
      $$
    `);
  }
}
