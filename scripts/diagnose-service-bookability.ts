/**
 * OPERATIONAL diagnosis (READ-ONLY): why can a service not be booked online,
 * branch by branch, provider by provider?
 *
 *   npm run services:diagnose-bookability -- <serviceId>
 *   node dist/scripts/diagnose-service-bookability.js <serviceId>   (built image)
 *
 * Answers the 422 "One or more of those services cannot be booked online"
 * (`unbookableReason` VARIABLE_PRICE / NO_DURATION / NO_PROVIDER) with the
 * condition that fails. Every test below is the PRODUCTION predicate imported
 * from the code (`branch-catalog.ts`, `provider-eligibility.sql.ts`), never a
 * copy, so this cannot disagree with what Ziyara Booking decided.
 *
 * Runs against DATABASE_URL inside a READ ONLY transaction; it writes nothing.
 * Prints staff names and ids only (no emails, phones or identity numbers).
 */
import 'dotenv/config';
import { DataSource, QueryRunner } from 'typeorm';

import { databaseSslOptions } from '../src/config/database-ssl';
import {
  offeredAtBranchSql,
  unbookableReasonSql,
} from '../src/modules/services/branch-catalog';
import { categorySelectedSql } from '../src/modules/services/offerable-service.filter';
import {
  assignedServicesCoverSql,
  classificationCoversSql,
  configuredServicesSql,
  eligibleProviderSql,
} from '../src/modules/staff/provider-eligibility.sql';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Service + its category state. `$1` service id. */
const SERVICE_SQL = `
  SELECT s.id, s.name, s."tenantId" AS tenant_id, t.slug AS tenant_slug,
         s.is_active, s.deleted_at IS NOT NULL AS deleted,
         s.pricing_type, s.duration_minutes,
         c.name AS category, c.is_active AS category_active,
         c.deleted_at IS NOT NULL AS category_deleted,
         p.name AS main_category, p.is_active AS main_active,
         p.deleted_at IS NOT NULL AS main_deleted,
         ${categorySelectedSql('c', 'p')} AS category_selected,
         ARRAY(SELECT b.name::text FROM service_prices pr
                 JOIN branches b ON b.id = pr."branchId"
                WHERE pr."serviceId" = s.id AND pr.is_active = true
                ORDER BY b.name) AS limited_to_branches
    FROM services s
    JOIN tenants t ON t.id = s."tenantId"
    LEFT JOIN service_categories c ON c.id = s."categoryId"
    LEFT JOIN service_categories p ON p.id = c."parentId"
   WHERE s.id = $1`;

/** Per active branch: offered there, and the booking sheet's verdict. `$1` tenant, `$2` service. */
const BRANCH_SQL = `
  SELECT b.id, b.name,
         ${offeredAtBranchSql('b.id')} AS offered,
         ${unbookableReasonSql('$1', 'b.id')} AS unbookable_reason
    FROM branches b
    JOIN services s ON s.id = $2
   WHERE b."tenantId" = $1 AND b.is_active = true AND b.deleted_at IS NULL
   ORDER BY b.name`;

/**
 * Every provider of the clinic, each condition of `providerAtBranchSql` on its
 * own. `$1` tenant, `$2` service, `$3` branch.
 */
const PROVIDER_SQL = `
  SELECT sp.id, COALESCE(u.full_name, '(no name)') AS name,
         EXISTS (SELECT 1 FROM staff_schedules ss
                  WHERE ss."staffId" = sp.id AND ss."branchId" = $3 AND ss.is_active = true)
           AS shift_at_branch,
         sp.deleted_at IS NOT NULL AS deleted,
         sp.is_available_for_booking AS available_online,
         sp.is_medical_provider AS medical,
         ${eligibleProviderSql('sp')} AS eligible,
         (sp.is_medical_provider = false OR ${classificationCoversSql('sp', 'ARRAY[$2::uuid]')})
           AS classification_covers,
         (sp.is_medical_provider = false OR ${assignedServicesCoverSql('sp', 'ARRAY[$2::uuid]')})
           AS ticks_allow,
         EXISTS (SELECT 1 FROM staff_services x
                  WHERE x."staffId" = sp.id AND x."serviceId" = $2) AS ticked,
         ${configuredServicesSql('sp', 'ARRAY[$2::uuid]')} AS configured
    FROM staff_profiles sp
    LEFT JOIN users u ON u.id = sp.user_id
   WHERE sp."tenantId" = $1
   ORDER BY shift_at_branch DESC, name`;

interface ProviderRow {
  id: string;
  name: string;
  shift_at_branch: boolean;
  deleted: boolean;
  available_online: boolean;
  medical: boolean;
  eligible: boolean;
  classification_covers: boolean;
  ticks_allow: boolean;
  ticked: boolean;
  configured: boolean;
}

/** The first condition that keeps this provider from counting, in the order the rule tests them. */
function blocker(r: ProviderRow): string | null {
  if (r.deleted) return 'profile deleted';
  if (!r.shift_at_branch) return 'no active shift at this branch';
  if (!r.available_online) return 'is_available_for_booking = false';
  if (!r.eligible)
    return 'not a medical provider and holds no bookable non-medical role';
  if (!r.classification_covers)
    return "service's category is outside the provider's classifications";
  if (!r.ticks_allow)
    return 'provider has other services ticked, but not this one';
  if (!r.configured)
    return r.medical
      ? 'uncategorised service not ticked for this provider'
      : 'non-medical provider without this service ticked';
  return null;
}

async function diagnose(q: QueryRunner, serviceId: string): Promise<void> {
  const [service] = (await q.query(SERVICE_SQL, [serviceId])) as Array<
    Record<string, unknown>
  >;
  if (!service) {
    console.log(`No service ${serviceId} in this database.`);
    return;
  }
  console.log('\n== Service');
  console.log(service);

  const branches = (await q.query(BRANCH_SQL, [
    service.tenant_id,
    serviceId,
  ])) as Array<{
    id: string;
    name: string;
    offered: boolean;
    unbookable_reason: string | null;
  }>;
  for (const b of branches) {
    const verdict = !b.offered
      ? 'NOT OFFERED (service is limited to other branches)'
      : (b.unbookable_reason ?? 'BOOKABLE');
    console.log(`\n== Branch ${b.name} (${b.id}): ${verdict}`);
    if (!b.offered) continue;
    const providers = (await q.query(PROVIDER_SQL, [
      service.tenant_id,
      serviceId,
      b.id,
    ])) as ProviderRow[];
    for (const p of providers) {
      const why = blocker(p);
      console.log(
        `  ${why ? 'x' : 'OK'} ${p.name} (${p.id})${why ? ` — ${why}` : ''}` +
          ` [medical=${p.medical} ticked=${p.ticked}]`,
      );
    }
  }
}

async function main(): Promise<void> {
  const serviceId = process.argv[2];
  if (!serviceId || !UUID.test(serviceId)) {
    throw new Error('Usage: diagnose-service-bookability <serviceId>');
  }
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error('DATABASE_URL is not set');
  const ds = new DataSource({
    type: 'postgres',
    url,
    ssl: databaseSslOptions(process.env),
  });
  await ds.initialize();
  const q = ds.createQueryRunner();
  try {
    await q.connect();
    await q.startTransaction();
    await q.query('SET TRANSACTION READ ONLY');
    await diagnose(q, serviceId);
    await q.rollbackTransaction();
  } finally {
    await q.release();
    await ds.destroy();
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
