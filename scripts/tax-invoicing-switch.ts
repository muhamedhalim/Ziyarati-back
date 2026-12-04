/**
 * OPERATIONAL script — turns VAT invoicing (spec 021) on or off for ONE clinic. The clinic cannot
 * do this itself. SAFE BY DEFAULT: without `--apply` it only shows the clinic's current state.
 *
 *   npm run tax-invoicing:switch -- --tenant <uuid> --on          (dry run)
 *   npm run tax-invoicing:switch -- --tenant <uuid> --on --apply
 *   npm run tax-invoicing:switch -- --tenant <uuid> --off --apply
 *
 * Turning it on requires a saved, VAT-registered tax profile. It affects only invoices issued from
 * then on, dated on or after the profile's effective date; it never rewrites an existing invoice.
 */
import 'dotenv/config';

import { SeedDataSource } from '../src/seed/data-source';

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const tenantId = args[args.indexOf('--tenant') + 1];
  const on = args.includes('--on');
  if (!args.includes('--tenant') || !/^[0-9a-f-]{36}$/i.test(tenantId ?? '')) {
    throw new Error('--tenant <uuid> is required');
  }
  if (on === args.includes('--off'))
    throw new Error('Give exactly one of --on, --off');

  await SeedDataSource.initialize();
  try {
    const [state] = await SeedDataSource.query(
      `SELECT t."name", p."vat_invoicing_enabled" AS enabled, p."zatca_stage" AS stage, v."vat_registered",
              v."vat_number", v."vat_effective_from"::text AS effective_from
         FROM "tenants" t
         LEFT JOIN "tenant_tax_profiles" p ON p."tenantId" = t."id"
         LEFT JOIN "tenant_tax_profile_versions" v ON v."id" = p."current_version_id"
        WHERE t."id" = $1`,
      [tenantId],
    );
    if (!state) throw new Error('No such clinic');
    console.log(state);
    if (on && !state.vat_registered) {
      throw new Error('The clinic has no VAT-registered tax profile');
    }
    if (!on && state.stage && state.stage !== 'OFF') {
      throw new Error('Switch the e-invoicing stage to OFF first');
    }
    if (!args.includes('--apply')) {
      console.log(
        `DRY RUN: VAT invoicing would be turned ${on ? 'ON' : 'OFF'}. Add --apply.`,
      );
      return;
    }
    await SeedDataSource.query(
      `UPDATE "tenant_tax_profiles"
          SET "vat_invoicing_enabled" = $2, "vat_invoicing_changed_at" = now(), "updated_at" = now()
        WHERE "tenantId" = $1`,
      [tenantId, on],
    );
    console.log(`VAT invoicing is now ${on ? 'ON' : 'OFF'} for this clinic.`);
  } finally {
    await SeedDataSource.destroy();
  }
}

main().catch((err: Error) => {
  console.error(err.message);
  process.exitCode = 1;
});
