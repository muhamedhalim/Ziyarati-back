import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Spec 021, phase 7 — credit notes. `credit_figures` holds what a note takes back, line by line,
 * frozen once; the notes of one invoice together are its credited ledger. `document_key` is the
 * note's rendered PDF.
 */
export class ZatcaCreditNotes1730188700000 implements MigrationInterface {
  name = 'ZatcaCreditNotes1730188700000';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(
      `ALTER TABLE "zatca_documents" ADD "credit_figures" jsonb, ADD "document_key" character varying(255)`,
    );
    await q.query(
      `CREATE INDEX "IDX_zatca_documents_dependency" ON "zatca_documents" ("depends_on_document_id") WHERE "depends_on_document_id" IS NOT NULL`,
    );
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query(`DROP INDEX "IDX_zatca_documents_dependency"`);
    await q.query(
      `ALTER TABLE "zatca_documents" DROP COLUMN "document_key", DROP COLUMN "credit_figures"`,
    );
  }
}
