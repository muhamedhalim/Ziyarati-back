import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Spec 021 (ZATCA e-invoicing), phase 3 — the clinic's tax identity and the VAT figures of an
 * invoice.
 *
 * FORWARD-ONLY for money: every new invoice column is NULL on existing rows and stays NULL for a
 * clinic whose VAT invoicing is off. No existing amount is read or rewritten.
 *
 * `tenant_tax_profile_versions` is append-only (an issued invoice points at the version it was
 * issued under); `tenant_tax_profiles` holds the current version and the per-clinic switch, which
 * is OFF until an operator turns it on (`scripts/tax-invoicing-switch.ts`).
 *
 * Permissions: `zatca.read` to the clinic owner and manager, `zatca.manage` to the owner only.
 * Self-seeding and self-asserting, like `NphiesPermissions`.
 */
export class TaxInvoicing1730188400000 implements MigrationInterface {
  name = 'TaxInvoicing1730188400000';

  private static readonly PERMISSIONS = [
    ['zatca.read', 'Read tax profile and e-invoicing status', 'medium'],
    ['zatca.manage', 'Manage tax profile and e-invoicing', 'high'],
  ] as const;

  private static readonly GRANTS: ReadonlyArray<readonly [string, string]> = [
    ['owner', 'zatca.read'],
    ['owner', 'zatca.manage'],
    ['manager', 'zatca.read'],
  ];

  public async up(q: QueryRunner): Promise<void> {
    await q.query(`
      CREATE TABLE "tenant_tax_profile_versions" (
        "id" uuid NOT NULL DEFAULT uuid_generate_v4(),
        "tenantId" uuid NOT NULL,
        "vat_registered" boolean NOT NULL,
        "vat_number" character varying(15),
        "vat_effective_from" date,
        "legal_name_ar" character varying(255),
        "legal_name_en" character varying(255),
        "cr_number" character varying(10),
        "building_number" character varying(4),
        "street" character varying(255),
        "additional_street" character varying(255),
        "district" character varying(128),
        "city" character varying(128),
        "postal_code" character varying(5),
        "province" character varying(128),
        "country_code" character(2) NOT NULL DEFAULT 'SA',
        "business_category" character varying(100),
        "created_by_user_id" uuid,
        "created_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
        CONSTRAINT "PK_tenant_tax_profile_versions" PRIMARY KEY ("id"),
        CONSTRAINT "UQ_tax_profile_versions_id_tenant" UNIQUE ("id", "tenantId"),
        CONSTRAINT "FK_tax_profile_versions_tenant" FOREIGN KEY ("tenantId")
          REFERENCES "tenants"("id") ON DELETE CASCADE,
        CONSTRAINT "CK_tax_profile_vat_number"
          CHECK ("vat_number" IS NULL OR "vat_number" ~ '^3[0-9]{13}3$'),
        CONSTRAINT "CK_tax_profile_registered_complete" CHECK (
          NOT "vat_registered" OR (
            "vat_number" IS NOT NULL AND "vat_effective_from" IS NOT NULL
            AND "legal_name_ar" IS NOT NULL AND "cr_number" IS NOT NULL
            AND "building_number" IS NOT NULL AND "street" IS NOT NULL
            AND "district" IS NOT NULL AND "city" IS NOT NULL
            AND "postal_code" IS NOT NULL
          )
        )
      )`);
    await q.query(
      `CREATE INDEX "IDX_tax_profile_versions_tenant" ON "tenant_tax_profile_versions" ("tenantId", "created_at")`,
    );
    await q.query(`
      CREATE FUNCTION "tax_profile_versions_immutable"() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        RAISE EXCEPTION 'tenant_tax_profile_versions rows are never updated';
      END $$`);
    await q.query(`
      CREATE TRIGGER "TRG_tax_profile_versions_immutable"
      BEFORE UPDATE ON "tenant_tax_profile_versions"
      FOR EACH ROW EXECUTE FUNCTION "tax_profile_versions_immutable"()`);

    await q.query(`
      CREATE TABLE "tenant_tax_profiles" (
        "tenantId" uuid NOT NULL,
        "current_version_id" uuid,
        "vat_invoicing_enabled" boolean NOT NULL DEFAULT false,
        "vat_invoicing_changed_at" TIMESTAMP WITH TIME ZONE,
        "updated_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
        CONSTRAINT "PK_tenant_tax_profiles" PRIMARY KEY ("tenantId"),
        CONSTRAINT "FK_tax_profiles_tenant" FOREIGN KEY ("tenantId")
          REFERENCES "tenants"("id") ON DELETE CASCADE,
        CONSTRAINT "FK_tax_profiles_current_version" FOREIGN KEY ("current_version_id", "tenantId")
          REFERENCES "tenant_tax_profile_versions"("id", "tenantId")
      )`);

    await q.query(
      `ALTER TABLE "services" ADD "tax_treatment" character varying(24) NOT NULL DEFAULT 'STANDARD'`,
    );
    await q.query(
      `ALTER TABLE "services" ADD CONSTRAINT "CK_services_tax_treatment"
         CHECK ("tax_treatment" IN ('STANDARD', 'ZERO_HEALTHCARE_CITIZEN'))`,
    );

    await q.query(`
      ALTER TABLE "invoices"
        ADD "tax_profile_version_id" uuid,
        ADD "taxable_amount" numeric(14,2),
        ADD "tax_total_amount" numeric(14,2),
        ADD "payable_rounding_amount" numeric(14,2),
        ADD "tax_breakdown" jsonb,
        ADD "buyer_tax_snapshot" text`);
    await q.query(
      `ALTER TABLE "invoices" ADD CONSTRAINT "FK_invoices_tax_profile_version"
         FOREIGN KEY ("tax_profile_version_id", "tenantId")
         REFERENCES "tenant_tax_profile_versions"("id", "tenantId")`,
    );
    // Either no VAT figures at all, or a complete set that adds up to the invoice total.
    await q.query(`
      ALTER TABLE "invoices" ADD CONSTRAINT "CK_invoices_tax_figures" CHECK (
        ("tax_profile_version_id" IS NULL AND "taxable_amount" IS NULL
          AND "tax_total_amount" IS NULL AND "payable_rounding_amount" IS NULL)
        OR
        ("tax_profile_version_id" IS NOT NULL AND "taxable_amount" IS NOT NULL
          AND "tax_total_amount" IS NOT NULL AND "payable_rounding_amount" IS NOT NULL
          AND "taxable_amount" + "tax_total_amount" + "payable_rounding_amount" = "total_amount")
      )`);

    await q.query(`
      ALTER TABLE "invoice_items"
        ADD "line_no" integer,
        ADD "tax_category" character(1),
        ADD "tax_rate_bp" integer,
        ADD "exemption_reason" character varying(24),
        ADD "allocated_gross_amount" numeric(14,2),
        ADD "net_amount" numeric(14,2),
        ADD "tax_amount" numeric(14,2)`);
    await q.query(`
      ALTER TABLE "invoice_items" ADD CONSTRAINT "CK_invoice_items_tax_figures" CHECK (
        "tax_category" IS NULL OR (
          "tax_category" IN ('S', 'Z') AND "tax_rate_bp" IS NOT NULL AND "line_no" IS NOT NULL
          AND "allocated_gross_amount" IS NOT NULL AND "net_amount" IS NOT NULL
          AND "tax_amount" IS NOT NULL
          AND "net_amount" + "tax_amount" = "allocated_gross_amount"
        )
      )`);

    await this.seedPermissions(q);
  }

  private async seedPermissions(q: QueryRunner): Promise<void> {
    // The base roles, if the boot seeder has not created them yet (guarded).
    for (const [slug, name, description] of [
      [
        'owner',
        'Clinic Owner',
        'Owns the clinic (tenant). Runs the business end-to-end.',
      ],
      [
        'manager',
        'Operations Manager',
        'Supervises staff, appointments and customers for the clinic.',
      ],
    ]) {
      await q.query(
        `INSERT INTO "roles" ("name", "slug", "description", "is_system")
         SELECT $2, $1::varchar, $3, true
         WHERE NOT EXISTS (
           SELECT 1 FROM "roles" WHERE "slug" = $1::varchar AND "tenantId" IS NULL
         )`,
        [slug, name, description],
      );
    }
    for (const [slug, name, risk] of TaxInvoicing1730188400000.PERMISSIONS) {
      await q.query(
        `INSERT INTO "permissions" ("name", "slug", "module", "scope", "risk_level")
         VALUES ($1, $2, 'zatca', 'tenant', $3)
         ON CONFLICT (slug) DO NOTHING`,
        [name, slug, risk],
      );
    }
    for (const [role, slug] of TaxInvoicing1730188400000.GRANTS) {
      await q.query(
        `INSERT INTO "role_permissions" ("roleId", "permissionId")
         SELECT r.id, p.id
           FROM "roles" r, "permissions" p
          WHERE r.slug = $1 AND r."tenantId" IS NULL AND p.slug = $2
            AND NOT EXISTS (
              SELECT 1 FROM "role_permissions" rp
               WHERE rp."roleId" = r.id AND rp."permissionId" = p.id
            )`,
        [role, slug],
      );
    }
    const granted: Array<{ pair: string }> = await q.query(
      `SELECT r.slug || ':' || p.slug AS pair
         FROM "role_permissions" rp
         JOIN "roles" r ON r.id = rp."roleId"
         JOIN "permissions" p ON p.id = rp."permissionId"
        WHERE p.slug LIKE 'zatca.%'`,
    );
    const expected = TaxInvoicing1730188400000.GRANTS.map(
      ([r, p]) => `${r}:${p}`,
    )
      .sort()
      .join();
    const actual = granted
      .map((g) => g.pair)
      .sort()
      .join();
    if (actual !== expected) {
      throw new Error(
        `TaxInvoicing: zatca.* grants are "${actual}", expected "${expected}"`,
      );
    }
  }

  /** Drops what this migration added. VAT figures already written are lost with their columns. */
  public async down(q: QueryRunner): Promise<void> {
    const slugs = TaxInvoicing1730188400000.PERMISSIONS.map(([slug]) => slug);
    await q.query(
      `DELETE FROM "role_permissions" rp USING "permissions" p
        WHERE rp."permissionId" = p.id AND p.slug = ANY($1::text[])`,
      [slugs],
    );
    await q.query(`DELETE FROM "permissions" WHERE slug = ANY($1::text[])`, [
      slugs,
    ]);
    await q.query(
      `ALTER TABLE "invoice_items"
         DROP CONSTRAINT "CK_invoice_items_tax_figures",
         DROP COLUMN "line_no", DROP COLUMN "tax_category", DROP COLUMN "tax_rate_bp",
         DROP COLUMN "exemption_reason", DROP COLUMN "allocated_gross_amount",
         DROP COLUMN "net_amount", DROP COLUMN "tax_amount"`,
    );
    await q.query(
      `ALTER TABLE "invoices"
         DROP CONSTRAINT "CK_invoices_tax_figures",
         DROP CONSTRAINT "FK_invoices_tax_profile_version",
         DROP COLUMN "tax_profile_version_id", DROP COLUMN "taxable_amount",
         DROP COLUMN "tax_total_amount", DROP COLUMN "payable_rounding_amount",
         DROP COLUMN "tax_breakdown", DROP COLUMN "buyer_tax_snapshot"`,
    );
    await q.query(
      `ALTER TABLE "services" DROP CONSTRAINT "CK_services_tax_treatment", DROP COLUMN "tax_treatment"`,
    );
    await q.query(`DROP TABLE "tenant_tax_profiles"`);
    await q.query(`DROP TABLE "tenant_tax_profile_versions"`);
    await q.query(`DROP FUNCTION "tax_profile_versions_immutable"()`);
  }
}
