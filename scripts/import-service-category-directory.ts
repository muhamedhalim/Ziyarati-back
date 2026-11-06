/**
 * OPERATIONAL script — imports the clinic specialty directory (20 main
 * categories + 230 subcategories transcribed from the "دليل تخصصات العيادات في
 * الأحساء" PDF, see src/modules/services/data/service-category-directory.ts)
 * into every clinic's `service_categories`, i.e. the Categories tab on
 * /app/services.
 *
 * IDEMPOTENT and NON-DESTRUCTIVE: it only INSERTS rows that are missing. An
 * existing category (matched by name, case/whitespace-insensitive, under the
 * same parent) is left exactly as it is; running it N times gives the same
 * result as running it once. A category a clinic soft-deleted is NOT brought
 * back unless you pass --restore-deleted. Each clinic runs in its own
 * transaction under a per-clinic advisory lock.
 *
 * Run (against the database in .env — CHECK DB_HOST/DB_NAME in the first
 * output line before running for real):
 *   npm run service-categories:import -- --dry-run
 *   npm run service-categories:import
 *   npm run service-categories:import -- --tenant <uuid-or-slug> [--restore-deleted]
 *
 * --dry-run runs the real code path and rolls every transaction back, so the
 * counts are exactly what a real run would do.
 * Requires the 1730152000000-ServiceCategoryHierarchy migration to be applied.
 */
import 'dotenv/config';
import { DataSource } from 'typeorm';

import { databaseSslOptions } from '../src/config/database-ssl';
import {
  SERVICE_CATEGORY_DIRECTORY,
  SERVICE_CATEGORY_DIRECTORY_MAIN_COUNT,
  SERVICE_CATEGORY_DIRECTORY_SUB_COUNT,
} from '../src/modules/services/data/service-category-directory';
import { seedServiceCategoryDirectoryForAllTenants } from '../src/modules/services/service-category-directory.seeder';

function flag(name: string): boolean {
  return process.argv.includes(`--${name}`);
}
function option(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

async function main(): Promise<void> {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error('DATABASE_URL is not set');
  const dryRun = flag('dry-run');
  const restoreDeleted = flag('restore-deleted');
  const tenantArg = option('tenant');

  // Sanity: the embedded dataset is the PDF's (20 / 230).
  const subs = SERVICE_CATEGORY_DIRECTORY.reduce(
    (n, g) => n + g.children.length,
    0,
  );
  if (
    SERVICE_CATEGORY_DIRECTORY.length !==
      SERVICE_CATEGORY_DIRECTORY_MAIN_COUNT ||
    subs !== SERVICE_CATEGORY_DIRECTORY_SUB_COUNT
  ) {
    throw new Error(
      `Dataset mismatch: ${SERVICE_CATEGORY_DIRECTORY.length} main / ${subs} sub`,
    );
  }

  const ds = new DataSource({
    type: 'postgres',
    url,
    ssl: databaseSslOptions(process.env),
  });
  await ds.initialize();
  try {
    const target = new URL(url);
    console.log(
      `Target database: ${target.hostname}:${target.port || '5432'}${target.pathname}` +
        `${dryRun ? '  (DRY RUN — nothing is written)' : ''}`,
    );

    let tenantId: string | undefined;
    if (tenantArg) {
      const rows = (await ds.query(
        `SELECT id FROM tenants WHERE deleted_at IS NULL AND (id::text = $1 OR slug = $1)`,
        [tenantArg],
      )) as { id: string }[];
      if (rows.length !== 1) {
        throw new Error(`No single active clinic matches "${tenantArg}"`);
      }
      tenantId = rows[0].id;
    }

    const results = await seedServiceCategoryDirectoryForAllTenants(ds, {
      tenantId,
      dryRun,
      restoreDeleted,
      onProgress: (r) =>
        console.log(
          `${r.slug.padEnd(32)} +${r.mainsCreated} main  +${r.subsCreated} sub` +
            `  (existing ${r.mainsExisting}/${r.subsExisting}` +
            `${r.restored ? `, restored ${r.restored}` : ''}` +
            `${r.skippedDeleted ? `, left deleted ${r.skippedDeleted}` : ''})`,
        ),
    });

    const sum = (f: (r: (typeof results)[number]) => number) =>
      results.reduce((n, r) => n + f(r), 0);
    console.log(
      `\n${dryRun ? 'Would create' : 'Created'}: ${sum((r) => r.mainsCreated)} main + ` +
        `${sum((r) => r.subsCreated)} sub across ${results.length} clinic(s); ` +
        `already present: ${sum((r) => r.mainsExisting)} main + ${sum((r) => r.subsExisting)} sub.`,
    );
  } finally {
    await ds.destroy();
  }
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
