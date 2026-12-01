/**
 * SIA-01 — operator tool for rotating CREDENTIALS_ENCRYPTION_KEY (the `enc:v1:` envelope of
 * EncryptionService: MFA secrets, integration and OAuth credentials, webhook signing secrets,
 * the WhatsApp access token, tenant AI keys, and clinic knowledge text).
 *
 *   node dist/src/credentials-reencrypt.js status               counts per column, nothing changes
 *   node dist/src/credentials-reencrypt.js reencrypt [--apply]  move every row onto the CURRENT key
 *
 * Rotation (infra/runbooks/secret-rotation.md, row 8):
 *   1. put the old value in CREDENTIALS_ENCRYPTION_KEY_PREVIOUS and a NEW value in
 *      CREDENTIALS_ENCRYPTION_KEY; deploy (the app now encrypts with the new key and still
 *      decrypts the old one);
 *   2. run `reencrypt --apply` as a one-off task with the API task definition;
 *   3. `status` must report previous_key_only = 0 and undecryptable = 0;
 *   4. remove CREDENTIALS_ENCRYPTION_KEY_PREVIOUS and deploy: the old (leaked) key opens nothing.
 *
 * Every write is a DRY RUN unless `--apply` is given. A row is rewritten only if it still holds
 * the value that was read (optimistic: a concurrent update wins). Output is counts only, never a
 * value or an identifier. Idempotent and resumable.
 *
 * Exit code 0 = ran cleanly; 1 = failed, OR some row could not be decrypted with either key
 * (those rows are reported and left untouched, so nothing is ever lost by this tool).
 */
import 'dotenv/config';
import { ConfigService } from '@nestjs/config';

import { EncryptionService } from './common/crypto/encryption.service';
import dataSource from './config/data-source';
import { validate } from './config/env.validation';

export interface Queryable {
  query(sql: string, params?: unknown[]): Promise<any>;
}

/** A column holding `enc:v1:` ciphertext. Names are constants, never user input. */
export interface CredentialColumn {
  table: string;
  column: string;
}

/**
 * Every column written through EncryptionService / KnowledgeContentCipher.
 * `credentials-reencrypt.spec.ts` fails if an entity gains a ciphertext column that is not here.
 */
export const CREDENTIAL_COLUMNS: readonly CredentialColumn[] = [
  { table: 'user_mfa', column: 'secret_enc' },
  { table: 'integration_connections', column: 'credentials_ciphertext' },
  { table: 'integration_connections', column: 'oauth_access_token_ciphertext' },
  {
    table: 'integration_connections',
    column: 'oauth_refresh_token_ciphertext',
  },
  { table: 'integration_webhook_endpoints', column: 'secret_ciphertext' },
  { table: 'webhook_endpoints', column: 'secret_ciphertext' },
  { table: 'whatsapp_accounts', column: 'access_token' },
  { table: 'whatsapp_accounts', column: 'registration_pin' },
  { table: 'tenant_ai_deployments', column: 'api_key_ciphertext' },
  { table: 'ai_knowledge_bases', column: 'content' },
  { table: 'ai_training_files', column: 'source_text' },
  // NPHIES client certificates (spec 020, T067). The evidence bodies (nphies_exchange_evidence.body_enc) are NOT
  // listed: that table is append-only by trigger, so its rows cannot be rewritten. They are protected by an envelope
  // (enc:ev1, KEK + data keys) and rotated with `nphies-evidence-rotate` (runbook row 12); legacy enc:v1 bodies get a
  // verified envelope copy there, after which this key is no longer needed for evidence.
  { table: 'nphies_provider_credentials', column: 'private_key_enc' },
  { table: 'nphies_provider_credentials', column: 'certificate_chain_enc' },
] as const;

export interface ColumnReport {
  table: string;
  column: string;
  encrypted: number;
  current_key: number;
  previous_key_only: number;
  undecryptable: number;
  rewritten: number;
  skipped_concurrent: number;
}

export interface Cipher {
  isEncrypted(value: string): boolean;
  isDecryptableWithCurrentKey(value: string): boolean;
  decrypt(value: string): string;
  encrypt(plaintext: string): string;
}

const BATCH = 200;
const ZERO_UUID = '00000000-0000-0000-0000-000000000000'; // every target table has a uuid "id"

export async function processColumn(
  db: Queryable,
  cipher: Cipher,
  target: CredentialColumn,
  apply: boolean,
): Promise<ColumnReport> {
  const report: ColumnReport = {
    table: target.table,
    column: target.column,
    encrypted: 0,
    current_key: 0,
    previous_key_only: 0,
    undecryptable: 0,
    rewritten: 0,
    skipped_concurrent: 0,
  };
  const col = `"${target.column}"`;
  const table = `"${target.table}"`;
  let after = ZERO_UUID;
  for (;;) {
    const rows: Array<{ id: string; value: string }> = await db.query(
      `SELECT "id"::text AS id, ${col} AS value FROM ${table}
        WHERE ${col} LIKE 'enc:v1:%' AND "id" > $1::uuid
        ORDER BY "id" LIMIT ${BATCH}`,
      [after],
    );
    if (rows.length === 0) break;
    for (const row of rows) {
      report.encrypted++;
      if (cipher.isDecryptableWithCurrentKey(row.value)) {
        report.current_key++;
        continue;
      }
      let plaintext: string;
      try {
        plaintext = cipher.decrypt(row.value);
      } catch {
        report.undecryptable++;
        continue;
      }
      report.previous_key_only++;
      if (!apply) continue;
      const updated: unknown = await db.query(
        `UPDATE ${table} SET ${col} = $1 WHERE "id" = $2::uuid AND ${col} = $3`,
        [cipher.encrypt(plaintext), row.id, row.value],
      );
      if (affectedRows(updated) === 1) report.rewritten++;
      else report.skipped_concurrent++;
    }
    after = rows[rows.length - 1].id;
  }
  return report;
}

/** node-postgres via TypeORM returns `[rows, affected]` for UPDATE; tests may return a number. */
function affectedRows(result: unknown): number {
  if (typeof result === 'number') return result;
  if (Array.isArray(result) && typeof result[1] === 'number') return result[1];
  return 0;
}

export async function run(
  db: Queryable,
  cipher: Cipher,
  apply: boolean,
  columns: readonly CredentialColumn[] = CREDENTIAL_COLUMNS,
): Promise<{
  columns: ColumnReport[];
  totals: Omit<ColumnReport, 'table' | 'column'>;
}> {
  const reports: ColumnReport[] = [];
  for (const target of columns) {
    reports.push(await processColumn(db, cipher, target, apply));
  }
  const totals = {
    encrypted: 0,
    current_key: 0,
    previous_key_only: 0,
    undecryptable: 0,
    rewritten: 0,
    skipped_concurrent: 0,
  };
  for (const r of reports) {
    for (const k of Object.keys(totals) as Array<keyof typeof totals>) {
      totals[k] += r[k];
    }
  }
  return { columns: reports, totals };
}

async function main(): Promise<number> {
  const command = process.argv[2] ?? 'status';
  if (command !== 'status' && command !== 'reencrypt') {
    process.stderr.write(
      `unknown command "${command}" (status | reencrypt [--apply])\n`,
    );
    return 1;
  }
  const apply = command === 'reencrypt' && process.argv.includes('--apply');
  const config = new ConfigService(
    validate(process.env as Record<string, unknown>),
  );
  const encryption = new EncryptionService(config);
  encryption.onModuleInit();
  if (!encryption.configured) {
    process.stderr.write(
      'CREDENTIALS_ENCRYPTION_KEY is not set; nothing can be checked.\n',
    );
    return 1;
  }
  await dataSource.initialize();
  try {
    const result = await run(dataSource, encryption, apply);
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    if (command === 'reencrypt' && !apply) {
      process.stdout.write(
        'Dry run: nothing was changed. Re-run with --apply.\n',
      );
    }
    if (result.totals.undecryptable > 0) {
      process.stderr.write(
        `${result.totals.undecryptable} value(s) open with neither key; they were left untouched. ` +
          'Do NOT remove CREDENTIALS_ENCRYPTION_KEY_PREVIOUS until this is 0 (or the rows are re-entered).\n',
      );
      return 1;
    }
    return 0;
  } finally {
    await dataSource.destroy();
  }
}

if (require.main === module) {
  main().then(
    (code) => process.exit(code),
    (err: unknown) => {
      process.stderr.write(
        `credentials-reencrypt failed: ${(err as Error)?.message ?? String(err)}\n`,
      );
      process.exit(1);
    },
  );
}
