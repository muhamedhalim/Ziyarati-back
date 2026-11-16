import { ConfigService } from '@nestjs/config';
import { randomBytes } from 'node:crypto';

import {
  FIELD_ENVELOPE_PREFIX,
  FieldEncryptionService,
} from './field-encryption.service';
import {
  FieldCipherRegistry,
  encryptedFieldTransformer,
} from './field-cipher.registry';

/** In-memory stand-in for the data_encryption_keys table (the only SQL the service issues). */
function fakeDb() {
  const keys: any[] = [];
  return {
    keys,
    query: jest.fn(async (sql: string, params: unknown[] = []) => {
      if (sql.startsWith('SELECT'))
        return keys
          .filter((k) => k.purpose === params[0])
          .map((k) => ({ ...k }));
      if (sql.startsWith('INSERT')) {
        if (keys.some((k) => k.status === 'ACTIVE')) {
          throw Object.assign(new Error('duplicate'), { code: '23505' });
        }
        keys.push({
          id: params[0],
          purpose: params[1],
          wrapped_key: params[2],
          kek_id: params[3],
          status: 'ACTIVE',
        });
        return [];
      }
      if (sql.startsWith('UPDATE')) {
        for (const k of keys) if (k.status === 'ACTIVE') k.status = 'RETIRED';
        return [];
      }
      return [];
    }),
  };
}

const KEK = randomBytes(32).toString('base64');
const BLIND = randomBytes(32).toString('base64');

async function build(cfg: Record<string, string | undefined>, db = fakeDb()) {
  const config = { get: (k: string) => cfg[k] } as unknown as ConfigService;
  const svc = new FieldEncryptionService(config, db as never);
  await svc.onModuleInit();
  return { svc, db };
}

const ON = {
  FIELD_ENCRYPTION_MODE: 'on',
  FIELD_ENCRYPTION_LOCAL_KEK: KEK,
  FIELD_BLIND_INDEX_KEY: BLIND,
};

describe('FieldEncryptionService (F-20)', () => {
  afterEach(() => FieldCipherRegistry.clear());

  it('mode off: writes pass through, no index, and nothing is created', async () => {
    const { svc, db } = await build({});
    expect(svc.enabled).toBe(false);
    expect(svc.encrypt('1234567890')).toBe('1234567890');
    expect(svc.blindIndex('t1', '1234567890')).toBeNull();
    expect(db.keys).toHaveLength(0);
  });

  it('mode on: round-trips, never stores plaintext, and uses a fresh IV every time', async () => {
    const { svc } = await build(ON);
    const a = svc.encrypt('1098765432') as string;
    const b = svc.encrypt('1098765432') as string;
    expect(a.startsWith(FIELD_ENVELOPE_PREFIX)).toBe(true);
    expect(a).not.toContain('1098765432');
    expect(a).not.toBe(b);
    expect(svc.decrypt(a)).toBe('1098765432');
  });

  it('reads legacy plaintext through unchanged and tolerates null/empty', async () => {
    const { svc } = await build(ON);
    expect(svc.decrypt('1098765432')).toBe('1098765432');
    expect(svc.decrypt(null)).toBeNull();
    expect(svc.encrypt('')).toBe('');
  });

  it('detects tampering and an unknown key without echoing the value', async () => {
    const { svc } = await build(ON);
    const enc = svc.encrypt('1098765432') as string;
    const parts = enc.split(':');
    parts[parts.length - 1] = Buffer.from('tampered').toString('base64');
    expect(() => svc.decrypt(parts.join(':'))).toThrow(/authentication/);
    try {
      svc.decrypt(
        `${FIELD_ENVELOPE_PREFIX}00000000-0000-0000-0000-000000000000:aaa:bbb:ccc`,
      );
    } catch (e) {
      expect(String((e as Error).message)).not.toContain('1098765432');
    }
  });

  it('blind index is deterministic, tenant-scoped, case/space-insensitive, and not the value', async () => {
    const { svc } = await build(ON);
    const a = svc.blindIndex('t1', 'ab123');
    expect(a).toBe(svc.blindIndex('t1', '  AB123 '));
    expect(a).not.toBe(svc.blindIndex('t2', 'ab123'));
    expect(a).not.toContain('ab123');
  });

  it('key rotation: old ciphertext stays readable, new writes use the new key, isCurrent tells them apart', async () => {
    const db = fakeDb();
    const { svc } = await build(ON, db);
    const before = svc.encrypt('1098765432') as string;
    expect(svc.isCurrent(before)).toBe(true);
    await svc.rotateDataKey();
    const after = svc.encrypt('1098765432') as string;
    expect(svc.isCurrent(after)).toBe(true);
    expect(svc.isCurrent(before)).toBe(false);
    expect(svc.decrypt(before)).toBe('1098765432');
    expect(before.split(':')[2]).not.toBe(after.split(':')[2]);
  });

  it('GAP-43: a running replica reloads keys another replica created, so a read recovers without a restart', async () => {
    const db = fakeDb();
    const a = await build(ON, db);
    const b = await build(ON, db);
    await b.svc.rotateDataKey();
    const rotated = b.svc.encrypt('1098765432') as string;

    // A has never seen the new key: this read fails, and asks for a reload.
    expect(() => a.svc.decrypt(rotated)).toThrow(/cannot be decrypted/);
    await a.svc.settleKeyRefresh();
    expect(a.svc.decrypt(rotated)).toBe('1098765432');
    a.svc.onApplicationShutdown();
    b.svc.onApplicationShutdown();
  });

  it('GAP-43: a malformed envelope never triggers a key reload', async () => {
    const db = fakeDb();
    const { svc } = await build(ON, db);
    const before = db.query.mock.calls.length;
    expect(() => svc.decrypt(`${FIELD_ENVELOPE_PREFIX}garbage`)).toThrow();
    await svc.settleKeyRefresh();
    expect(db.query.mock.calls.length).toBe(before);
    svc.onApplicationShutdown();
  });

  it('a restarted process unwraps the stored key and reads existing ciphertext', async () => {
    const db = fakeDb();
    const first = await build(ON, db);
    const enc = first.svc.encrypt('1098765432') as string;
    const second = await build(ON, db);
    expect(second.svc.decrypt(enc)).toBe('1098765432');
    expect(db.keys).toHaveLength(1);
  });

  it('blind-index key rotation: lookups try the previous key too', async () => {
    const OLD = randomBytes(32).toString('base64');
    const oldOnly = (
      await build({ ...ON, FIELD_BLIND_INDEX_KEY: OLD })
    ).svc.blindIndex('t1', 'x1')!;
    const { svc } = await build({ ...ON, FIELD_BLIND_INDEX_KEY_PREVIOUS: OLD });
    expect(svc.blindIndexCandidates('t1', 'x1')).toContain(oldOnly);
    expect(svc.blindIndexCandidates('t1', 'x1')).toHaveLength(2);
  });

  it('refuses mode on without a key provider or without a blind-index key', async () => {
    await expect(
      build({ FIELD_ENCRYPTION_MODE: 'on', FIELD_BLIND_INDEX_KEY: BLIND }),
    ).rejects.toThrow(/KMS_KEY_ID/);
    await expect(
      build({ FIELD_ENCRYPTION_MODE: 'on', FIELD_ENCRYPTION_LOCAL_KEK: KEK }),
    ).rejects.toThrow(/BLIND_INDEX_KEY/);
    await expect(
      build({ ...ON, FIELD_BLIND_INDEX_KEY: 'c2hvcnQ=' }),
    ).rejects.toThrow(/32 bytes/);
  });

  it('the column transformer encrypts on write and decrypts on read through the registered service', async () => {
    const { svc } = await build(ON);
    const stored = encryptedFieldTransformer.to('1098765432') as string;
    expect(stored.startsWith(FIELD_ENVELOPE_PREFIX)).toBe(true);
    expect(encryptedFieldTransformer.from(stored)).toBe('1098765432');
    expect(encryptedFieldTransformer.from('legacy-plain')).toBe('legacy-plain');
    expect(svc.enabled).toBe(true);
  });

  it('the transformer is a pass-through when no service is registered (CLI, narrow unit tests)', () => {
    expect(encryptedFieldTransformer.to('1098765432')).toBe('1098765432');
    expect(encryptedFieldTransformer.from('1098765432')).toBe('1098765432');
  });
});
