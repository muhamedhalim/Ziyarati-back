/**
 * Operator tool for NPHIES evidence key rotation (spec 020, Phase 2 close-out, decision 1).
 *
 *   node dist/src/nphies-evidence-rotate.js status                  counts only, nothing changes
 *   node dist/src/nphies-evidence-rotate.js rotate-dek [--apply]    retire the active data key, create a new one
 *   node dist/src/nphies-evidence-rotate.js rewrap [--apply]        move data keys onto the current KEK
 *   node dist/src/nphies-evidence-rotate.js reencrypt-legacy [--apply]  verified envelope copies of old enc:v1 rows
 *   node dist/src/nphies-evidence-rotate.js verify                  read every body with the CURRENT configuration
 *   node dist/src/nphies-evidence-rotate.js retirement              read every body with the previous KEK and the
 *                                                                   credentials key REMOVED, and report if they may go
 *
 * It never updates or deletes an evidence row and never removes a key; `retirement` only reports. Every write is a dry
 * run unless `--apply` is given. Output is counts and key ids only. Exit code 0 = ran cleanly and (for `verify` and
 * `retirement`) nothing failed; 1 otherwise. See infra/runbooks/secret-rotation.md, row 12.
 */
import 'dotenv/config';
import { ConfigService } from '@nestjs/config';

import { EncryptionService } from './common/crypto/encryption.service';
import dataSource from './config/data-source';
import { validate } from './config/env.validation';
import {
  EVIDENCE_KEK_ENV,
  NphiesEvidenceCipher,
} from './modules/nphies/messaging/nphies-evidence-cipher.service';
import { NphiesEvidenceRotationService } from './modules/nphies/messaging/nphies-evidence-rotation.service';

const COMMANDS = [
  'status',
  'rotate-dek',
  'rewrap',
  'reencrypt-legacy',
  'verify',
  'retirement',
] as const;

/** The same configuration with the previous KEKs and the credentials keys removed: proof they are not needed. */
export function currentOnlyConfig(raw: Record<string, unknown>) {
  const copy = { ...raw };
  delete copy[EVIDENCE_KEK_ENV.KMS_PREVIOUS];
  delete copy[EVIDENCE_KEK_ENV.LOCAL_PREVIOUS];
  delete copy.CREDENTIALS_ENCRYPTION_KEY;
  delete copy.CREDENTIALS_ENCRYPTION_KEY_PREVIOUS;
  return copy;
}

async function main(): Promise<number> {
  const command = process.argv[2] ?? 'status';
  if (!(COMMANDS as readonly string[]).includes(command)) {
    process.stderr.write(
      `unknown command "${command}" (${COMMANDS.join(' | ')})\n`,
    );
    return 1;
  }
  const apply = process.argv.includes('--apply');
  const env = validate(process.env as Record<string, unknown>);
  const config = new ConfigService(env);
  const legacy = new EncryptionService(config);
  legacy.onModuleInit();
  const cipher = new NphiesEvidenceCipher(config, dataSource, legacy);
  const svc = new NphiesEvidenceRotationService(dataSource, cipher);
  await dataSource.initialize();
  try {
    let result: unknown;
    let code = 0;
    switch (command) {
      case 'status':
        result = await svc.status();
        break;
      case 'rotate-dek':
        result = apply
          ? { newActiveDataKeyId: await cipher.rotateDataKey() }
          : { dryRun: true };
        break;
      case 'rewrap':
        result = await svc.rewrapDataKeys(apply);
        if ((result as { failed: number }).failed > 0) code = 1;
        break;
      case 'reencrypt-legacy':
        result = await svc.reencryptLegacy(apply);
        if ((result as { failed: number }).failed > 0) code = 1;
        break;
      case 'verify':
        result = await svc.verifyAll();
        if (
          (result as { failed: number; mismatched: number }).failed +
            (result as { mismatched: number }).mismatched >
          0
        )
          code = 1;
        break;
      case 'retirement': {
        const cfg = new ConfigService(currentOnlyConfig(env));
        const strictLegacy = new EncryptionService(cfg);
        strictLegacy.onModuleInit();
        const strict = new NphiesEvidenceCipher(cfg, dataSource, strictLegacy);
        result = await svc.retirement(strict);
        const r = result as {
          previousKekRetirable: boolean;
          legacyKeyRetirable: boolean;
        };
        if (!r.previousKekRetirable && !r.legacyKeyRetirable) code = 1;
        break;
      }
    }
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    if (
      !apply &&
      ['rotate-dek', 'rewrap', 'reencrypt-legacy'].includes(command)
    ) {
      process.stdout.write(
        'Dry run: nothing was changed. Re-run with --apply.\n',
      );
    }
    return code;
  } finally {
    await dataSource.destroy();
  }
}

if (require.main === module) {
  main().then(
    (code) => process.exit(code),
    (err: unknown) => {
      process.stderr.write(
        `nphies-evidence-rotate failed: ${(err as Error)?.message ?? String(err)}\n`,
      );
      process.exit(1);
    },
  );
}
