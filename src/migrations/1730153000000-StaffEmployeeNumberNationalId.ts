import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Optional `employee_number` and `national_id` on `staff_profiles`.
 *
 * ADDITIVE and NON-DESTRUCTIVE: two nullable varchar(50) columns, no default,
 * no backfill — every existing row simply gets NULL. Idempotent (IF NOT EXISTS).
 * `down()` drops only these two columns.
 */
export class StaffEmployeeNumberNationalId1730153000000
  implements MigrationInterface
{
  name = 'StaffEmployeeNumberNationalId1730153000000';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(
      `ALTER TABLE "staff_profiles" ADD COLUMN IF NOT EXISTS "employee_number" character varying(50) NULL`,
    );
    await q.query(
      `ALTER TABLE "staff_profiles" ADD COLUMN IF NOT EXISTS "national_id" character varying(50) NULL`,
    );
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query(
      `ALTER TABLE "staff_profiles" DROP COLUMN IF EXISTS "national_id"`,
    );
    await q.query(
      `ALTER TABLE "staff_profiles" DROP COLUMN IF EXISTS "employee_number"`,
    );
  }
}
