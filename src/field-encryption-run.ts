/**
 * Operator tool for patient-identifier encryption (audit F-20):
 *
 *   node dist/src/field-encryption-run.js status
 *   node dist/src/field-encryption-run.js backfill   [--apply]   encrypt legacy plaintext + fill the blind index
 *   node dist/src/field-encryption-run.js reencrypt  [--apply] [--all-blind]   move rows onto the ACTIVE data key
 *   node dist/src/field-encryption-run.js rotate-key [--apply]   retire the active data key and create a new one
 *   node dist/src/field-encryption-run.js decrypt-all [--apply]  roll back: write plaintext again, clear the index
 *
 * Run as a ONE-OFF task with the API task definition (same env, same database). Every write command
 * is a DRY RUN unless `--apply` is given. Output is counts only, never an identifier. All commands
 * are idempotent and resumable: re-running after an interruption continues where it stopped.
 *
 * Exit code 0 = ran, 1 = failed (including any row that could not be written).
 */
import 'dotenv/config';
import { ConfigService } from '@nestjs/config';

import { FieldEncryptionService } from './common/crypto/field-encryption.service';
import dataSource from './config/data-source';
import { validate } from './config/env.validation';

export interface Queryable {
  query(sql: string, params?: unknown[]): Promise<any>;
}

export interface BatchResult {
  scanned: number;
  updated: number;
  conflicts: number;
}

const BATCH = 500;

interface Row {
  id: string;
  tenantId: string;
  national_id: string;
  national_id_bidx: string | null;
}

async function* batches(
  db: Queryable,
  where: string,
  params: unknown[] = [],
): AsyncGenerator<Row[]> {
  let after = '00000000-0000-0000-0000-000000000000';
  for (;;) {
    const rows: Row[] = await db.query(
      `SELECT "id", "tenantId", "national_id", "national_id_bidx" FROM "customers"
        WHERE "national_id" IS NOT NULL AND "id" > $1 AND (${where})
        ORDER BY "id" LIMIT ${BATCH}`,
      [after, ...params],
    );
    if (rows.length === 0) return;
    yield rows;
    after = rows[rows.length - 1].id;
  }
}

/** Writes one row; a unique-index clash (two ids that normalise equal) is counted, not fatal. */
async function writeRow(
  db: Queryable,
  row: Row,
  nationalId: string,
  bidx: string | null,
): Promise<'updated' | 'conflict'> {
  try {
    await db.query(
      `UPDATE "customers" SET "national_id" = $1, "national_id_bidx" = $2 WHERE "id" = $3 AND "national_id" = $4`,
      [nationalId, bidx, row.id, row.national_id],
    );
    return 'updated';
  } catch (err) {
    if ((err as { code?: string }).code === '23505') return 'conflict';
    throw err;
  }
}

export async function backfill(
  db: Queryable,
  crypto: FieldEncryptionService,
  apply: boolean,
): Promise<BatchResult> {
  if (!crypto.enabled)
    throw new Error('FIELD_ENCRYPTION_MODE must be "on" to backfill');
  const out: BatchResult = { scanned: 0, updated: 0, conflicts: 0 };
  for await (const rows of batches(
    db,
    `"national_id" NOT LIKE 'enc:v2:%' OR "national_id_bidx" IS NULL`,
  )) {
    for (const row of rows) {
      out.scanned += 1;
      const plain = crypto.decrypt(row.national_id) as string;
      const enc = crypto.isEncrypted(row.national_id)
        ? row.national_id
        : (crypto.encrypt(plain) as string);
      if (!apply) continue;
      const res = await writeRow(
        db,
        row,
        enc,
        crypto.blindIndex(row.tenantId, plain),
      );
      if (res === 'updated') out.updated += 1;
      else out.conflicts += 1;
    }
  }
  return out;
}

export async function reencrypt(
  db: Queryable,
  crypto: FieldEncryptionService,
  apply: boolean,
  allBlind = false,
): Promise<BatchResult> {
  if (!crypto.enabled)
    throw new Error('FIELD_ENCRYPTION_MODE must be "on" to re-encrypt');
  const out: BatchResult = { scanned: 0, updated: 0, conflicts: 0 };
  // The active key id is not exposed; "not current" is decided per value with isCurrent().
  for await (const rows of batches(
    db,
    allBlind ? 'true' : `"national_id" LIKE 'enc:v2:%'`,
  )) {
    for (const row of rows) {
      if (!allBlind && crypto.isCurrent(row.national_id)) continue;
      out.scanned += 1;
      const plain = crypto.decrypt(row.national_id) as string;
      const enc =
        allBlind && crypto.isCurrent(row.national_id)
          ? row.national_id
          : (crypto.encrypt(plain) as string);
      if (!apply) continue;
      const res = await writeRow(
        db,
        row,
        enc,
        crypto.blindIndex(row.tenantId, plain),
      );
      if (res === 'updated') out.updated += 1;
      else out.conflicts += 1;
    }
  }
  return out;
}

export async function decryptAll(
  db: Queryable,
  crypto: FieldEncryptionService,
  apply: boolean,
): Promise<BatchResult> {
  const out: BatchResult = { scanned: 0, updated: 0, conflicts: 0 };
  for await (const rows of batches(db, `"national_id" LIKE 'enc:v2:%'`)) {
    for (const row of rows) {
      out.scanned += 1;
      if (!apply) continue;
      const res = await writeRow(
        db,
        row,
        crypto.decrypt(row.national_id) as string,
        null,
      );
      if (res === 'updated') out.updated += 1;
      else out.conflicts += 1;
    }
  }
  return out;
}

export async function status(db: Queryable): Promise<Record<string, number>> {
  const [r] = await db.query(`
    SELECT COUNT(*) FILTER (WHERE "national_id" IS NOT NULL)::int AS with_identifier,
           COUNT(*) FILTER (WHERE "national_id" LIKE 'enc:v2:%')::int AS encrypted,
           COUNT(*) FILTER (WHERE "national_id" IS NOT NULL AND "national_id" NOT LIKE 'enc:v2:%')::int AS plaintext,
           COUNT(*) FILTER (WHERE "national_id" IS NOT NULL AND "national_id_bidx" IS NULL)::int AS missing_index
      FROM "customers"`);
  return r;
}

async function main(): Promise<number> {
  const command = process.argv[2] ?? 'status';
  const apply = process.argv.includes('--apply');
  const config = new ConfigService(
    validate(process.env as Record<string, unknown>),
  );
  await dataSource.initialize();
  try {
    const crypto = new FieldEncryptionService(config, dataSource);
    await crypto.onModuleInit();
    let result: unknown;
    switch (command) {
      case 'status':
        result = await status(dataSource);
        break;
      case 'backfill':
        result = await backfill(dataSource, crypto, apply);
        break;
      case 'reencrypt':
        result = await reencrypt(
          dataSource,
          crypto,
          apply,
          process.argv.includes('--all-blind'),
        );
        break;
      case 'decrypt-all':
        result = await decryptAll(dataSource, crypto, apply);
        break;
      case 'rotate-key':
        if (apply) result = { newKeyId: await crypto.rotateDataKey() };
        else
          result = {
            note: 'dry run: would retire the active data key and create a new one',
          };
        break;
      default:
        process.stderr.write(`unknown command "${command}"\n`);
        return 1;
    }
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    if (command !== 'status' && !apply)
      process.stdout.write(
        'Dry run: nothing was changed. Re-run with --apply.\n',
      );
    const conflicts = (result as Partial<BatchResult>)?.conflicts ?? 0;
    return conflicts > 0 ? 1 : 0;
  } finally {
    await dataSource.destroy();
  }
}

if (require.main === module) {
  main().then(
    (code) => process.exit(code),
    (err: unknown) => {
      process.stderr.write(
        `field-encryption-run failed: ${(err as Error)?.message ?? String(err)}\n`,
      );
      process.exit(1);
    },
  );
}
