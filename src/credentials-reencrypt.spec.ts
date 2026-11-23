import * as fs from 'node:fs';
import * as path from 'node:path';
import { randomBytes } from 'node:crypto';
import { ConfigService } from '@nestjs/config';

import { EncryptionService } from './common/crypto/encryption.service';
import {
  CREDENTIAL_COLUMNS,
  processColumn,
  run,
  type Queryable,
} from './credentials-reencrypt';

const OLD_KEY = randomBytes(32).toString('base64');
const NEW_KEY = randomBytes(32).toString('base64');
const OTHER_KEY = randomBytes(32).toString('base64');

function service(current: string, previous?: string): EncryptionService {
  const s = new EncryptionService(
    new ConfigService({
      CREDENTIALS_ENCRYPTION_KEY: current,
      ...(previous ? { CREDENTIALS_ENCRYPTION_KEY_PREVIOUS: previous } : {}),
    }),
  );
  s.onModuleInit();
  return s;
}

/** In-memory single-table fake that understands exactly the two statements the tool sends. */
class FakeTable implements Queryable {
  constructor(public rows: Array<{ id: string; value: string | null }>) {}
  updates = 0;
  async query(sql: string, params: unknown[] = []): Promise<any> {
    if (sql.trimStart().startsWith('SELECT')) {
      const after = params[0] as string;
      return this.rows
        .filter((r) => r.value?.startsWith('enc:v1:') && r.id > after)
        .sort((a, b) => a.id.localeCompare(b.id))
        .slice(0, 200)
        .map((r) => ({ id: r.id, value: r.value }));
    }
    if (sql.trimStart().startsWith('UPDATE')) {
      const [next, id, expected] = params as [string, string, string];
      const row = this.rows.find((r) => r.id === id && r.value === expected);
      if (!row) return [[], 0];
      row.value = next;
      this.updates++;
      return [[], 1];
    }
    throw new Error(`unexpected SQL: ${sql}`);
  }
}

const id = (n: number) =>
  `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

describe('credentials-reencrypt (SIA-01 CREDENTIALS_ENCRYPTION_KEY rotation)', () => {
  const target = { table: 'user_mfa', column: 'secret_enc' };

  it('dry run reports rows still on the previous key and changes nothing', async () => {
    const before = service(OLD_KEY);
    const table = new FakeTable([
      { id: id(1), value: before.encrypt('totp-secret-1') },
      { id: id(2), value: service(NEW_KEY).encrypt('totp-secret-2') },
      { id: id(3), value: 'legacy-plaintext' },
      { id: id(4), value: null },
    ]);
    const snapshot = JSON.stringify(table.rows);

    const report = await processColumn(
      table,
      service(NEW_KEY, OLD_KEY),
      target,
      false,
    );

    expect(report).toMatchObject({
      encrypted: 2,
      current_key: 1,
      previous_key_only: 1,
      undecryptable: 0,
      rewritten: 0,
    });
    expect(JSON.stringify(table.rows)).toBe(snapshot);
  });

  it('--apply moves every row onto the new key; afterwards the old key opens nothing', async () => {
    const old = service(OLD_KEY);
    const table = new FakeTable(
      Array.from({ length: 450 }, (_, i) => ({
        id: id(i + 1),
        value: old.encrypt(`credential-${i}`),
      })),
    );

    const rotating = service(NEW_KEY, OLD_KEY);
    const report = await processColumn(table, rotating, target, true);
    expect(report).toMatchObject({
      encrypted: 450,
      previous_key_only: 450,
      rewritten: 450,
    });

    // Second pass: nothing left on the old key (idempotent).
    const again = await processColumn(table, rotating, target, true);
    expect(again).toMatchObject({
      encrypted: 450,
      current_key: 450,
      previous_key_only: 0,
      rewritten: 0,
    });

    // The retired key alone can no longer read any row; the new key alone reads all of them.
    const newOnly = service(NEW_KEY);
    const oldOnly = service(OLD_KEY);
    table.rows.forEach((r, i) => {
      expect(newOnly.decrypt(r.value as string)).toBe(`credential-${i}`);
      expect(() => oldOnly.decrypt(r.value as string)).toThrow();
    });
  });

  it('leaves a value that opens with neither key untouched and reports it', async () => {
    const stranger = service(OTHER_KEY).encrypt('unknown');
    const table = new FakeTable([{ id: id(1), value: stranger }]);
    const report = await processColumn(
      table,
      service(NEW_KEY, OLD_KEY),
      target,
      true,
    );
    expect(report).toMatchObject({ undecryptable: 1, rewritten: 0 });
    expect(table.rows[0].value).toBe(stranger);
  });

  it('never overwrites a row changed concurrently (optimistic update)', async () => {
    const table = new FakeTable([
      { id: id(1), value: service(OLD_KEY).encrypt('x') },
    ]);
    const original = table.query.bind(table);
    table.query = async (sql: string, params?: unknown[]) => {
      if (sql.trimStart().startsWith('UPDATE')) {
        table.rows[0].value = service(NEW_KEY).encrypt('changed-by-user');
      }
      return original(sql, params);
    };
    const report = await processColumn(
      table,
      service(NEW_KEY, OLD_KEY),
      target,
      true,
    );
    expect(report).toMatchObject({
      previous_key_only: 1,
      rewritten: 0,
      skipped_concurrent: 1,
    });
    expect(service(NEW_KEY).decrypt(table.rows[0].value as string)).toBe(
      'changed-by-user',
    );
  });

  it('run() aggregates every registered column', async () => {
    const table = new FakeTable([]);
    const result = await run(table, service(NEW_KEY, OLD_KEY), false);
    expect(result.columns).toHaveLength(CREDENTIAL_COLUMNS.length);
    expect(result.totals.encrypted).toBe(0);
  });

  it('the registry covers every property the code encrypts with EncryptionService / KnowledgeContentCipher', () => {
    const registered = new Set(CREDENTIAL_COLUMNS.map((c) => c.column));
    const found = new Set<string>();
    const walk = (dir: string) => {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, e.name);
        if (e.isDirectory()) walk(p);
        else if (p.endsWith('.ts') && !p.endsWith('.spec.ts')) {
          const src = fs.readFileSync(p, 'utf8');
          // `prop: this.encryption.encrypt(`, `x.prop = this.cipher.seal(`, `const secret_enc = this.crypto.encrypt(`
          const re =
            /(?:([a-z_]+)\s*:\s*|\.([a-z_]+)\s*=\s*|const\s+([a-z_]+)\s*=\s*)(?:dto\.\w+\s*\?\s*)?this\.(?:encryption|crypto|cipher)\.(?:encrypt|seal)\(/g;
          for (const m of src.matchAll(re)) found.add(m[1] ?? m[2] ?? m[3]);
        }
      }
    };
    walk(path.join(__dirname, 'modules'));
    expect(found.size).toBeGreaterThanOrEqual(6);
    const missing = [...found].filter((c) => !registered.has(c));
    expect(missing).toEqual([]);
  });
});
