/**
 * OPERATIONAL report (READ-ONLY): which existing accounts still need medical
 * provider configuration after migration 1730188200000-StaffProfessionalProfile.
 *
 *   npm run providers:profile-report
 *   npm run providers:profile-report -- --tenant <uuid-or-slug>
 *   node dist/scripts/provider-profile-report.js            (built image)
 *
 * Runs against DATABASE_URL inside a READ ONLY transaction; it writes nothing.
 * Prints staff names (no emails, phones or identity numbers).
 */
import 'dotenv/config';
import { DataSource, QueryRunner } from 'typeorm';

import { databaseSslOptions } from '../src/config/database-ssl';
import {
  PROVIDER_REPORT_SECTIONS,
  providerReportSql,
} from '../src/modules/staff/provider-profile-report.sql';

interface Row {
  tenant_slug: string;
  staff_id: string | null;
  user_id: string;
  full_name: string | null;
  detail: string | null;
}

function option(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

async function report(q: QueryRunner, tenant: string | null): Promise<void> {
  for (const section of PROVIDER_REPORT_SECTIONS) {
    const rows = (await q.query(providerReportSql(section.key), [
      tenant,
    ])) as Row[];
    console.log(`\n== ${section.title} (${rows.length})`);
    for (const r of rows) {
      console.log(
        `  ${r.tenant_slug} | ${r.full_name ?? '(no name)'} | ` +
          `${r.staff_id ? `staff ${r.staff_id}` : `user ${r.user_id}`}` +
          `${r.detail ? ` | ${r.detail}` : ''}`,
      );
    }
  }
}

async function main(): Promise<void> {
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
    const [db] = (await q.query('SELECT current_database() AS name')) as Array<{
      name: string;
    }>;
    console.log(`Provider profile report — database "${db.name}"`);
    await report(q, option('tenant') ?? null);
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
