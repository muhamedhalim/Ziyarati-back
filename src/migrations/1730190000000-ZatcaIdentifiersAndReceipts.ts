import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Spec 021, phase 10: the identifiers read from each signed XML, and the 80 mm receipt rendered
 * beside an invoice's A4 PDF.
 */
export class ZatcaIdentifiersAndReceipts1730190000000 implements MigrationInterface {
  name = 'ZatcaIdentifiersAndReceipts1730190000000';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(`
      ALTER TABLE "zatca_documents"
        ADD COLUMN IF NOT EXISTS "xml_uuid" uuid,
        ADD COLUMN IF NOT EXISTS "xml_counter" bigint,
        ADD COLUMN IF NOT EXISTS "xml_invoice_hash" varchar(200),
        ADD COLUMN IF NOT EXISTS "xml_previous_hash" varchar(200)`);
    await q.query(`
      ALTER TABLE "invoices"
        ADD COLUMN IF NOT EXISTS "receipt_key" varchar,
        ADD COLUMN IF NOT EXISTS "receipt_rendered_version" int`);
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query(`
      ALTER TABLE "invoices"
        DROP COLUMN IF EXISTS "receipt_rendered_version",
        DROP COLUMN IF EXISTS "receipt_key"`);
    await q.query(`
      ALTER TABLE "zatca_documents"
        DROP COLUMN IF EXISTS "xml_previous_hash",
        DROP COLUMN IF EXISTS "xml_invoice_hash",
        DROP COLUMN IF EXISTS "xml_counter",
        DROP COLUMN IF EXISTS "xml_uuid"`);
  }
}
