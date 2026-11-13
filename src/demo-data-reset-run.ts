/**
 * One-time DEMO DATA reset — `npm run demo-data:reset -- <flags>`. Read the header of
 * `maintenance/demo-reset/demo-data-reset.ts` for exactly what is deleted, kept and held.
 *
 *   --discover                 list what was identified (clinics, plans, protected users, held clinics, file counts)
 *   --dry-run                  (default) run every delete in a transaction and roll back: exact counts, nothing changes
 *   --apply                    execute. Needs ALL of:
 *       --confirm-demo-reset            you assert the data is demo
 *       --confirm-database <name>       must equal the database you are connected to
 *       --backup-dir <dir>              a pg_dump is written there first and verified (or --backup-attested <snapshot id>)
 *       --production-verified           additionally required when the target looks like production
 *       --skip-storage                  only when object storage is not configured and files will be purged separately
 *   --keep-tenant <uuid>       never delete this clinic (repeatable)
 *   --release-held <uuid>      delete a clinic that was HELD for unverified gateway records, after you checked the
 *                              gateway dashboard (repeatable; a clinic holding a protected user can never be released)
 *   --include-marketplace-patients   also delete marketplace patient accounts (table "patients"); off by default
 *   --retry-storage            re-purge clinic prefixes the last apply could not purge (storage failed after the commit)
 *
 * Connection and bucket come from the environment the app already uses (DATABASE_URL, S3_BUCKET, ...):
 * no credential is accepted on the command line or printed. Prints counts, ids and masked references only.
 * Exit 0 = done / dry run, 1 = refused, failed (rolled back) or PARTIAL (database clean, some files not purged).
 */
import 'dotenv/config';
import { userInfo } from 'node:os';
import { ConfigService } from '@nestjs/config';

import dataSource from './config/data-source';
import { makePgDumpBackup } from './maintenance/demo-reset/backup';
import {
  ResetRefusal,
  UUID_RE,
  retryStoragePurge,
  runDemoDataReset,
  type ResetOptions,
} from './maintenance/demo-reset/demo-data-reset';
import {
  StorageServiceAdapter,
  type ResetStorage,
} from './maintenance/demo-reset/storage';
import { StorageService } from './modules/storage/storage.service';

const KNOWN_FLAGS = [
  'discover',
  'dry-run',
  'apply',
  'confirm-demo-reset',
  'confirm-database',
  'production-verified',
  'keep-tenant',
  'release-held',
  'include-marketplace-patients',
  'backup-dir',
  'backup-attested',
  'skip-storage',
  'retry-storage',
];

const argv = process.argv.slice(2);
const flag = (n: string) => argv.includes(`--${n}`);
function values(name: string): string[] {
  const out: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === `--${name}` && argv[i + 1]) out.push(argv[i + 1]);
    else if (argv[i].startsWith(`--${name}=`))
      out.push(argv[i].slice(name.length + 3));
  }
  return out;
}

function looksLikeProduction(url: string | undefined): boolean {
  if (process.env.NODE_ENV === 'production') return true;
  try {
    const host = new URL(url ?? '').hostname;
    return !['localhost', '127.0.0.1', '::1', '[::1]'].includes(host);
  } catch {
    return true; // cannot tell -> treat as production
  }
}

function buildStorage(): ResetStorage | null {
  const bucket = process.env.S3_BUCKET;
  if (!bucket) return null;
  // No storage ledger on purpose: the reset deletes the clinics' ledger rows itself, and a ledger
  // `clearTenant` after that would re-insert a usage row for a clinic that no longer exists (FK 23503),
  // which made a fully successful purge report PARTIAL on the first production run.
  const storage = new StorageService(new ConfigService({}));
  return new StorageServiceAdapter(storage, bucket);
}

function refuse(message: string): number {
  process.stderr.write(`Refused: ${message}\n`);
  return 1;
}

async function main(): Promise<number> {
  const unknown = argv.filter(
    (a) =>
      a.startsWith('--') && !KNOWN_FLAGS.includes(a.slice(2).split('=')[0]),
  );
  if (unknown.length) return refuse(`unknown option(s): ${unknown.join(' ')}`);
  const apply = flag('apply');
  if (apply && (flag('dry-run') || flag('discover')))
    return refuse('--apply cannot be combined with --dry-run or --discover.');
  const bad = [...values('keep-tenant'), ...values('release-held')].filter(
    (i) => !UUID_RE.test(i),
  );
  if (bad.length) return refuse(`not a clinic id (uuid): ${bad.join(', ')}`);

  await dataSource.initialize();
  try {
    const [{ db }] = await dataSource.query(`SELECT current_database() AS db`);

    if (flag('retry-storage')) {
      const storage = buildStorage();
      if (!storage)
        return refuse('object storage is not configured (S3_BUCKET).');
      const results = await retryStoragePurge(dataSource, storage);
      process.stdout.write(
        `${JSON.stringify({ database: db, results }, null, 2)}\n`,
      );
      return results.some((r) => r.status === 'failed') ? 1 : 0;
    }

    if (apply) {
      if (!flag('confirm-demo-reset'))
        return refuse('--apply needs --confirm-demo-reset.');
      if (values('confirm-database')[0] !== db)
        return refuse(
          `--confirm-database must equal the connected database ("${db}").`,
        );
      if (
        looksLikeProduction(process.env.DATABASE_URL) &&
        !flag('production-verified')
      )
        return refuse(
          'this looks like a production target. Review the dry-run report and the held clinics, then add --production-verified.',
        );
    }

    const backupDir = values('backup-dir')[0];
    const opts: ResetOptions = {
      mode: apply ? 'apply' : flag('discover') ? 'discover' : 'dry-run',
      database: db,
      keepTenantIds: values('keep-tenant'),
      releaseHeldTenantIds: values('release-held'),
      includeMarketplacePatients: flag('include-marketplace-patients'),
      storage: flag('skip-storage') ? null : buildStorage(),
      skipStorage: flag('skip-storage'),
      backup:
        backupDir && process.env.DATABASE_URL
          ? makePgDumpBackup({
              databaseUrl: process.env.DATABASE_URL,
              dir: backupDir,
              database: db,
            })
          : null,
      backupAttested: values('backup-attested')[0],
      operator: userInfo().username,
    };
    const report = await runDemoDataReset(dataSource, opts);
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    if (report.mode === 'apply')
      process.stdout.write(
        report.status === 'PARTIAL'
          ? 'APPLIED. The database is clean but some files were not purged: fix storage access and run --retry-storage.\n'
          : 'APPLIED and committed.\n',
      );
    else
      process.stdout.write(
        `${report.mode === 'discover' ? 'Discovery' : 'Dry run'} - nothing was changed. See the header of this file for --apply.\n`,
      );
    return report.status === 'PARTIAL' ? 1 : 0;
  } finally {
    await dataSource.destroy();
  }
}

main().then(
  (code) => process.exit(code),
  (err: unknown) => {
    const refusal = err instanceof ResetRefusal;
    process.stderr.write(
      `demo data reset ${refusal ? 'refused' : 'failed (rolled back)'}: ${(err as Error)?.message ?? String(err)}\n`,
    );
    process.exit(1);
  },
);
