import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * GAP-06 (gap audit 2026-11-16) — a clinic created without an explicit locale
 * used to get UTC / USD from the COLUMN default, three hours off Saudi time.
 *
 * Only the column DEFAULTS move. A metadata-only `ALTER ... SET DEFAULT`: no row
 * is rewritten and no existing clinic changes (a clinic already on UTC may have
 * chosen it, or may simply never have opened settings — telling those apart needs
 * the live data, so correcting existing rows is a separate, reviewed step).
 */
export class TenantLocaleDefaultsKsa1730181000000
  implements MigrationInterface
{
  name = 'TenantLocaleDefaultsKsa1730181000000';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(
      `ALTER TABLE "tenants" ALTER COLUMN "default_currency" SET DEFAULT 'SAR'`,
    );
    await q.query(
      `ALTER TABLE "tenants" ALTER COLUMN "default_timezone" SET DEFAULT 'Asia/Riyadh'`,
    );
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query(
      `ALTER TABLE "tenants" ALTER COLUMN "default_currency" SET DEFAULT 'USD'`,
    );
    await q.query(
      `ALTER TABLE "tenants" ALTER COLUMN "default_timezone" SET DEFAULT 'UTC'`,
    );
  }
}
