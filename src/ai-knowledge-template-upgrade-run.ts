/**
 * One-time backfill of stored clinic knowledge templates to version 2 —
 * `npm run ai-knowledge:upgrade-templates -- [--apply] [--tenant <uuid>]`.
 * Read the header of `maintenance/knowledge-template-upgrade.ts` for what it
 * changes.
 *
 * Run as a ONE-OFF task with the API task definition (so it sees the same env,
 * database and encryption key), after the release that reads version 2 is live
 * on both the API and the worker. DRY RUN BY DEFAULT: without `--apply` it only
 * reads. The running worker re-indexes what was upgraded within its next sweep
 * (`AI_BATCH_POLL_CRON`, every 5 minutes); run it again without `--apply` to see
 * the statuses.
 *
 * Prints clinic ids, statuses and counts only, never template text or a
 * credential. Exit 0 = done, 1 = refused, or some template could not be read or
 * upgraded.
 */
import 'dotenv/config';
import { ConfigService } from '@nestjs/config';

import { EncryptionService } from './common/crypto/encryption.service';
import dataSource from './config/data-source';
import { validate } from './config/env.validation';
import {
  formatUpgradeReport,
  parseUpgradeArgs,
  upgradeKnowledgeTemplates,
} from './maintenance/knowledge-template-upgrade';
import { KnowledgeContentCipher } from './modules/ai/knowledge/knowledge-content-cipher.service';

function describeTarget(url: string | undefined): string {
  try {
    const u = new URL(url ?? '');
    return `${u.hostname}:${u.port || '5432'}${u.pathname}`;
  } catch {
    return '(DATABASE_URL not set; using the driver defaults)';
  }
}

async function main(): Promise<number> {
  const options = parseUpgradeArgs(process.argv.slice(2));
  const config = new ConfigService(
    validate(process.env as Record<string, unknown>),
  );
  const encryption = new EncryptionService(config);
  encryption.onModuleInit();
  process.stdout.write(
    `Target database: ${describeTarget(process.env.DATABASE_URL)}` +
      `${options.apply ? '' : '  (dry run: nothing is written)'}\n`,
  );
  await dataSource.initialize();
  try {
    const report = await upgradeKnowledgeTemplates(
      dataSource,
      new KnowledgeContentCipher(encryption),
      options,
    );
    process.stdout.write(`${formatUpgradeReport(report)}\n`);
    if (!options.apply && report.outcomes['would-upgrade']) {
      process.stdout.write('Re-run with --apply to upgrade them.\n');
    }
    if (report.outcomes.upgraded) {
      process.stdout.write(
        config.get('AI_KNOWLEDGE_AUTO_PROCESS') === 'false'
          ? 'AI_KNOWLEDGE_AUTO_PROCESS=false: the worker will NOT re-index these.\n'
          : 'The worker re-indexes upgraded templates in its next sweep.\n',
      );
    }
    if (report.outcomes.busy || report.outcomes.changed) {
      process.stdout.write('Run again for the busy or changed templates.\n');
    }
    return report.outcomes.unreadable || report.outcomes.failed ? 1 : 0;
  } finally {
    await dataSource.destroy();
  }
}

main().then(
  (code) => process.exit(code),
  (err: unknown) => {
    process.stderr.write(
      `knowledge template upgrade failed: ${(err as Error)?.message ?? String(err)}\n`,
    );
    process.exit(1);
  },
);
