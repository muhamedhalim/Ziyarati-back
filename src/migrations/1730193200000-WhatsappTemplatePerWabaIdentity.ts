import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * A clinic's WhatsApp template is identified per WhatsApp Business Account.
 *
 * Meta scopes a template to ONE WABA: name + language are unique inside a WABA,
 * an approval on WABA A says nothing about WABA B, and the same library entry
 * submitted to two WABAs is two independent Meta templates with two ids and two
 * verdicts. The old keys were per TENANT:
 *
 *  - `UQ_c4791507af5090872c5fb9276da` UNIQUE (tenantId, name, language)
 *  - `UQ_whatsapp_templates_tenant_library_key` (tenantId, library_key), live rows
 *
 * so a clinic with numbers on two WABAs could hold a library template on only
 * one of them, and the sync of the second WABA matched (by name) and rewrote
 * the first WABA's row. This migration moves both keys to
 * (tenant, WABA, …). `waba_id` is NULL only for a draft that has no target
 * account yet; COALESCE keeps such drafts unique per tenant, as before.
 *
 * Safety:
 *  - Every existing row already satisfies the old, stricter keys, so the new
 *    (wider) unique indexes cannot fail to build on existing data.
 *  - The new indexes are created BEFORE the old ones are dropped, inside the
 *    migration's transaction: there is no window without a uniqueness guard.
 *  - No row is read, moved or deleted. `whatsapp_templates` is small (at most
 *    a few hundred rows per clinic), so a plain (non-concurrent) build is fine.
 *  - The old constraint is looked up by its columns, not only by its generated
 *    name, so an environment where it was renamed is handled too.
 *
 * Rollback: `down` restores the per-tenant keys, but ONLY if no tenant has used
 * the new freedom (the same name+language or library entry on two WABAs). If it
 * has, `down` refuses with the offending count instead of failing half-way —
 * those rows must be resolved first (a per-tenant key cannot hold them).
 */
export class WhatsappTemplatePerWabaIdentity1730193200000 implements MigrationInterface {
  public async up(q: QueryRunner): Promise<void> {
    await q.query(`
      CREATE UNIQUE INDEX IF NOT EXISTS "UQ_whatsapp_templates_tenant_waba_name_language"
        ON "whatsapp_templates" ("tenantId", (COALESCE("waba_id", '')), "name", "language")
    `);
    await q.query(`
      CREATE UNIQUE INDEX IF NOT EXISTS "UQ_whatsapp_templates_tenant_waba_library_key"
        ON "whatsapp_templates" ("tenantId", (COALESCE("waba_id", '')), "library_key")
        WHERE "library_key" IS NOT NULL AND "deleted_at" IS NULL
    `);

    // The per-tenant (tenantId, name, language) unique constraint, whatever its name.
    const old: Array<{ conname: string }> = await q.query(`
      SELECT c.conname
        FROM pg_constraint c
       WHERE c.conrelid = '"whatsapp_templates"'::regclass
         AND c.contype = 'u'
         AND (
           SELECT array_agg(a.attname::text ORDER BY a.attname)
             FROM unnest(c.conkey) k
             JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = k
         ) = ARRAY['language', 'name', 'tenantId']::text[]
    `);
    for (const { conname } of old) {
      await q.query(
        `ALTER TABLE "whatsapp_templates" DROP CONSTRAINT "${conname.replace(/"/g, '""')}"`,
      );
    }
    await q.query(
      `DROP INDEX IF EXISTS "UQ_whatsapp_templates_tenant_library_key"`,
    );
  }

  public async down(q: QueryRunner): Promise<void> {
    const [names] = await q.query(`
      SELECT count(*)::int AS n FROM (
        SELECT 1 FROM "whatsapp_templates"
         GROUP BY "tenantId", "name", "language" HAVING count(*) > 1
      ) d
    `);
    const [keys] = await q.query(`
      SELECT count(*)::int AS n FROM (
        SELECT 1 FROM "whatsapp_templates"
         WHERE "library_key" IS NOT NULL AND "deleted_at" IS NULL
         GROUP BY "tenantId", "library_key" HAVING count(*) > 1
      ) d
    `);
    if ((names?.n ?? 0) > 0 || (keys?.n ?? 0) > 0) {
      throw new Error(
        `Cannot restore per-tenant WhatsApp template keys: ${names?.n ?? 0} name/language group(s) ` +
          `and ${keys?.n ?? 0} library-entry group(s) exist on more than one WABA of the same tenant. ` +
          'Resolve those rows first.',
      );
    }
    await q.query(`
      CREATE UNIQUE INDEX IF NOT EXISTS "UQ_whatsapp_templates_tenant_library_key"
        ON "whatsapp_templates" ("tenantId", "library_key")
        WHERE "library_key" IS NOT NULL AND "deleted_at" IS NULL
    `);
    await q.query(`
      ALTER TABLE "whatsapp_templates"
        ADD CONSTRAINT "UQ_c4791507af5090872c5fb9276da" UNIQUE ("tenantId", "name", "language")
    `);
    await q.query(
      `DROP INDEX IF EXISTS "UQ_whatsapp_templates_tenant_waba_library_key"`,
    );
    await q.query(
      `DROP INDEX IF EXISTS "UQ_whatsapp_templates_tenant_waba_name_language"`,
    );
  }
}
