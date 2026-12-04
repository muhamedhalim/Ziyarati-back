/**
 * OPERATIONAL script — sets which Wafeq environment ONE clinic may use for e-invoicing (spec 021).
 * SAFE BY DEFAULT: without `--apply` it only shows the clinic's current state.
 *
 *   npm run zatca:stage -- --tenant <uuid> --stage SIMULATION          (dry run)
 *   npm run zatca:stage -- --tenant <uuid> --stage SIMULATION --apply
 *   npm run zatca:stage -- --tenant <uuid> --stage OFF --apply
 *
 * PRODUCTION cannot be set here: what is reported to production cannot be removed, so it is set
 * only through the platform go-live step (`POST /platform/zatca/tenants/:id/stage`).
 */
import 'dotenv/config';

import { SeedDataSource } from '../src/seed/data-source';

const STAGES = ['OFF', 'SIMULATION'];

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const option = (name: string) =>
    args.includes(name) ? (args[args.indexOf(name) + 1] ?? '') : '';
  const tenantId = option('--tenant');
  const stage = option('--stage');
  if (!/^[0-9a-f-]{36}$/i.test(tenantId)) {
    throw new Error('--tenant <uuid> is required');
  }
  if (!STAGES.includes(stage)) {
    throw new Error(`--stage must be one of ${STAGES.join(', ')}`);
  }

  // Where production is served, real patients' invoices must not go to the test environment.
  if (
    stage === 'SIMULATION' &&
    process.env.WAFEQ_ZATCA_MODE === 'simulation_and_production'
  ) {
    throw new Error('This deployment does not run clinics in simulation');
  }

  await SeedDataSource.initialize();
  try {
    const [state] = await SeedDataSource.query(
      `SELECT t."name", COALESCE(p."zatca_stage", 'OFF') AS stage, v."vat_registered", v."vat_number"
         FROM "tenants" t
         LEFT JOIN "tenant_tax_profiles" p ON p."tenantId" = t."id"
         LEFT JOIN "tenant_tax_profile_versions" v ON v."id" = p."current_version_id"
        WHERE t."id" = $1`,
      [tenantId],
    );
    if (!state) throw new Error('No such clinic');
    console.log(state);
    if (state.stage === 'PRODUCTION') {
      throw new Error('A production clinic is not changed by this script');
    }
    if (!args.includes('--apply')) {
      console.log(`DRY RUN: the stage would become ${stage}. Add --apply.`);
      return;
    }
    await SeedDataSource.query(
      `INSERT INTO "tenant_tax_profiles" ("tenantId", "zatca_stage", "zatca_stage_changed_at")
       VALUES ($1, $2, now())
       ON CONFLICT ("tenantId") DO UPDATE
         SET "zatca_stage" = $2, "zatca_stage_changed_at" = now(), "updated_at" = now()`,
      [tenantId, stage],
    );
    console.log(`The e-invoicing stage is now ${stage} for this clinic.`);
  } finally {
    await SeedDataSource.destroy();
  }
}

main().catch((err: Error) => {
  console.error(err.message);
  process.exitCode = 1;
});
