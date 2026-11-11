import { ConfigService } from '@nestjs/config';
import type { DataSource } from 'typeorm';

import { FieldCipherRegistry } from './common/crypto/field-cipher.registry';
import { encryptedFieldTransformer } from './common/crypto/field-cipher.registry';
import { FieldEncryptionService } from './common/crypto/field-encryption.service';
import {
  STAFF_TARGET,
  backfill,
  decryptAll,
  resolveTarget,
  status,
  type Queryable,
} from './field-encryption-run';
import { StaffNationalIdEncryption1730172000000 } from './migrations/1730172000000-StaffNationalIdEncryption';

/** R2-3: staff national IDs use the same envelope as customers, without a blind index. */
describe('staff national_id encryption (F-20 / R2-3)', () => {
  const kek = Buffer.alloc(32, 7).toString('base64');
  const blind = Buffer.alloc(32, 9).toString('base64');
  let crypto: FieldEncryptionService;

  beforeEach(async () => {
    const config = new ConfigService({
      FIELD_ENCRYPTION_MODE: 'on',
      FIELD_ENCRYPTION_LOCAL_KEK: kek,
      FIELD_BLIND_INDEX_KEY: blind,
    });
    const ds = {
      query: jest.fn().mockResolvedValue([]),
    } as unknown as DataSource;
    crypto = new FieldEncryptionService(config, ds);
    await crypto.onModuleInit();
  });
  afterEach(() => crypto.onApplicationShutdown());

  it('the entity transformer encrypts on write and decrypts on read', () => {
    const stored = encryptedFieldTransformer.to('1012345678') as string;
    expect(stored.startsWith('enc:v2:')).toBe(true);
    expect(stored).not.toContain('1012345678');
    expect(encryptedFieldTransformer.from(stored)).toBe('1012345678');
    // legacy plaintext keeps reading through
    expect(encryptedFieldTransformer.from('1012345678')).toBe('1012345678');
    expect(FieldCipherRegistry.current()).toBe(crypto);
  });

  it('--target resolves, and rejects unknown tables (no SQL from user input)', () => {
    expect(resolveTarget('staff')).toBe(STAFF_TARGET);
    expect(resolveTarget(undefined).table).toBe('customers');
    expect(() => resolveTarget('users; DROP TABLE x')).toThrow('unknown');
  });

  function fakeDb(rows: unknown[]) {
    const writes: Array<{ sql: string; params: unknown[] }> = [];
    let served = false;
    const db: Queryable = {
      query: async (sql: string, params: unknown[] = []) => {
        if (/^\s*UPDATE/.test(sql)) {
          writes.push({ sql, params });
          return [];
        }
        if (/^\s*SELECT/.test(sql) && /"id" >/.test(sql)) {
          if (served) return [];
          served = true;
          return rows;
        }
        return [];
      },
    };
    return { db, writes };
  }

  it('backfill (staff) encrypts legacy plaintext and writes no blind index', async () => {
    const { db, writes } = fakeDb([
      {
        id: 'a',
        tenantId: 't1',
        national_id: '1012345678',
        national_id_bidx: null,
      },
    ]);
    const res = await backfill(db, crypto, true, STAFF_TARGET);
    expect(res).toEqual({ scanned: 1, updated: 1, conflicts: 0 });
    expect(writes).toHaveLength(1);
    expect(writes[0].sql).toContain('"staff_profiles"');
    expect(writes[0].sql).not.toContain('national_id_bidx');
    const [enc, id, old] = writes[0].params as string[];
    expect(enc.startsWith('enc:v2:')).toBe(true);
    expect(id).toBe('a');
    expect(old).toBe('1012345678'); // optimistic guard: only the row that was read
    expect(crypto.decrypt(enc)).toBe('1012345678');
  });

  it('backfill dry run changes nothing', async () => {
    const { db, writes } = fakeDb([
      {
        id: 'a',
        tenantId: 't1',
        national_id: '1012345678',
        national_id_bidx: null,
      },
    ]);
    const res = await backfill(db, crypto, false, STAFF_TARGET);
    expect(res.scanned).toBe(1);
    expect(writes).toHaveLength(0);
  });

  it('decrypt-all (rollback) writes the plaintext back', async () => {
    const enc = crypto.encrypt('AB123456') as string;
    const { db, writes } = fakeDb([
      { id: 'a', tenantId: 't1', national_id: enc, national_id_bidx: null },
    ]);
    const res = await decryptAll(db, crypto, true, STAFF_TARGET);
    expect(res.updated).toBe(1);
    expect((writes[0].params as string[])[0]).toBe('AB123456');
  });

  it('status reports counts for the staff table without an index column', async () => {
    let sql = '';
    await status(
      {
        query: async (s: string) => {
          sql = s;
          return [{}];
        },
      },
      STAFF_TARGET,
    );
    expect(sql).toContain('"staff_profiles"');
    expect(sql).not.toContain('national_id_bidx');
  });

  describe('migration', () => {
    const m = new StaffNationalIdEncryption1730172000000();
    it('up widens the column to text', async () => {
      const q = { query: jest.fn().mockResolvedValue([]) };
      await m.up(q as never);
      expect(q.query).toHaveBeenCalledWith(
        expect.stringContaining('ALTER COLUMN "national_id" TYPE text'),
      );
    });
    it('down refuses while encrypted values exist and changes nothing', async () => {
      const q = { query: jest.fn().mockResolvedValueOnce([{ c: 3 }]) };
      await expect(m.down(q as never)).rejects.toThrow(/encrypted/);
      expect(q.query).toHaveBeenCalledTimes(1);
    });
    it('down keeps text when a value would not fit 50 characters', async () => {
      const q = {
        query: jest
          .fn()
          .mockResolvedValueOnce([{ c: 0 }])
          .mockResolvedValueOnce([{ c: 1 }]),
      };
      await m.down(q as never);
      expect(q.query).toHaveBeenCalledTimes(2);
    });
    it('down narrows back when everything fits', async () => {
      const q = {
        query: jest
          .fn()
          .mockResolvedValueOnce([{ c: 0 }])
          .mockResolvedValueOnce([{ c: 0 }])
          .mockResolvedValueOnce([]),
      };
      await m.down(q as never);
      expect(q.query).toHaveBeenLastCalledWith(
        expect.stringContaining('character varying(50)'),
      );
    });
  });
});
