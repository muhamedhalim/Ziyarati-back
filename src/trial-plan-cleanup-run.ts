/**
 * One-time DEMO trial-plan cleanup — see `maintenance/trial-plan-cleanup.ts` for what it deletes,
 * what it never touches, and what makes a plan "provably demo".
 *
 *   node dist/src/trial-plan-cleanup-run.js --discover
 *   node dist/src/trial-plan-cleanup-run.js --plan-id <uuid> [--plan-id <uuid> ...]   (dry run)
 *   node dist/src/trial-plan-cleanup-run.js --name-pattern '^Trial'                    (dry run)
 *   ... --apply --confirm-demo-data --confirm-database <name> [--production-verified]
 *
 * DRY RUN BY DEFAULT: every delete runs in one transaction that is then rolled back, so the
 * before/after counts are exact and nothing changes. `--apply` additionally needs
 * `--confirm-demo-data` (you assert the data is demo) and `--confirm-database <name>` (must equal
 * the database you are connected to). Against a production-looking target (NODE_ENV=production or a
 * non-local host) it also needs `--production-verified`, an explicit statement that you proved the
 * selected plans hold only demo data. Prints table names and counts, never a row value.
 *
 * Exit code 0 = done (or dry run), 1 = refused or failed (the transaction is rolled back).
 */
import 'dotenv/config';

import dataSource from './config/data-source';
import {
  discoverTrialCandidates,
  planIdsByNamePattern,
  runCleanup,
} from './maintenance/trial-plan-cleanup';

function args(name: string): string[] {
  const out: string[] = [];
  const argv = process.argv;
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
    return true; // cannot tell → treat as production
  }
}

async function main(): Promise<number> {
  const apply = process.argv.includes('--apply');
  await dataSource.initialize();
  try {
    const [{ db }] = await dataSource.query(`SELECT current_database() AS db`);

    if (process.argv.includes('--discover')) {
      const candidates = await discoverTrialCandidates(dataSource.manager);
      process.stdout.write(
        `${JSON.stringify({ database: db, candidates }, null, 2)}\n` +
          'Discovery is a hint only. Pass the ids you have verified with --plan-id.\n',
      );
      return 0;
    }

    const planIds = [...args('plan-id')];
    const pattern = args('name-pattern')[0];
    if (pattern) {
      planIds.push(
        ...(await planIdsByNamePattern(dataSource.manager, pattern)),
      );
    }
    if (!planIds.length) {
      process.stderr.write(
        'usage: trial-plans:cleanup (--discover | --plan-id <uuid>... | --name-pattern <regex>) [--apply --confirm-demo-data --confirm-database <name> [--production-verified]]\n',
      );
      return 1;
    }

    if (apply) {
      if (!process.argv.includes('--confirm-demo-data')) {
        process.stderr.write('Refused: --apply needs --confirm-demo-data.\n');
        return 1;
      }
      if (args('confirm-database')[0] !== db) {
        process.stderr.write(
          `Refused: --confirm-database must equal the connected database ("${db}").\n`,
        );
        return 1;
      }
      if (
        looksLikeProduction(process.env.DATABASE_URL) &&
        !process.argv.includes('--production-verified')
      ) {
        process.stderr.write(
          'Refused: this looks like a production target. Verify the plans hold only demo data, then add --production-verified.\n',
        );
        return 1;
      }
    }

    const report = await runCleanup(dataSource.manager, {
      planIds,
      apply,
      database: db,
    });
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    process.stdout.write(
      apply
        ? 'APPLIED and committed.\n'
        : 'Dry run — nothing was changed. Re-run with --apply (see the header of this file) to delete.\n',
    );
    return 0;
  } finally {
    await dataSource.destroy();
  }
}

main().then(
  (code) => process.exit(code),
  (err: unknown) => {
    process.stderr.write(
      `trial plan cleanup failed (rolled back): ${(err as Error)?.message ?? String(err)}\n`,
    );
    process.exit(1);
  },
);
