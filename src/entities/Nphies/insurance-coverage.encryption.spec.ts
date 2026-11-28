import { ConfigService } from '@nestjs/config';
import { randomBytes } from 'node:crypto';

import {
  FIELD_ENVELOPE_PREFIX,
  FieldEncryptionService,
} from '../../common/crypto/field-encryption.service';
import { FieldCipherRegistry } from '../../common/crypto/field-cipher.registry';
import { loadEntityMetadata } from '../../modules/data-governance/entity-metadata.test-util';

/**
 * NPHIES spec 020, task T034 — the coverage member id is stored as an `enc:v2` envelope through the
 * existing FieldEncryptionService seam, with a tenant-scoped blind index. All values are synthetic.
 */
function dekStore() {
  const keys: Array<Record<string, unknown>> = [];
  return {
    query: jest.fn(async (sql: string, params: unknown[] = []) => {
      if (sql.startsWith('SELECT'))
        return keys
          .filter((k) => k.purpose === params[0])
          .map((k) => ({ ...k }));
      if (sql.startsWith('INSERT')) {
        keys.push({
          id: params[0],
          purpose: params[1],
          wrapped_key: params[2],
          kek_id: params[3],
          status: 'ACTIVE',
        });
      }
      return [];
    }),
  };
}

async function service() {
  const cfg: Record<string, string> = {
    FIELD_ENCRYPTION_MODE: 'on',
    FIELD_ENCRYPTION_LOCAL_KEK: randomBytes(32).toString('base64'),
    FIELD_BLIND_INDEX_KEY: randomBytes(32).toString('base64'),
  };
  const svc = new FieldEncryptionService(
    { get: (k: string) => cfg[k] } as unknown as ConfigService,
    dekStore() as never,
  );
  await svc.onModuleInit(); // registers itself in FieldCipherRegistry
  return svc;
}

describe('InsuranceCoverage member id (spec 020, T034)', () => {
  afterEach(() => FieldCipherRegistry.clear());

  const memberTransformer = async () => {
    const meta = (await loadEntityMetadata()).find(
      (m) => m.tableName === 'insurance_coverages',
    );
    const col = meta?.columns.find((c) => c.databaseName === 'member_id_enc');
    return col?.transformer as {
      to: (v: string) => string;
      from: (v: string) => string;
    };
  };

  it('the member id column is encrypted on write and decrypted on read (enc:v2)', async () => {
    await service();
    const t = await memberTransformer();
    expect(t).toBeDefined();
    const stored = t.to('SYN-MEMBER-001');
    expect(stored.startsWith(FIELD_ENVELOPE_PREFIX)).toBe(true);
    expect(stored).not.toContain('SYN-MEMBER-001');
    expect(t.from(stored)).toBe('SYN-MEMBER-001');
  });

  it('writes the same plaintext as a different envelope each time (fresh IV)', async () => {
    await service();
    const t = await memberTransformer();
    expect(t.to('SYN-MEMBER-001')).not.toBe(t.to('SYN-MEMBER-001'));
  });

  it('the blind index is deterministic, tenant-scoped and is not the value', async () => {
    const svc = await service();
    const a = svc.blindIndex('tenant-a', 'SYN-MEMBER-001');
    expect(a).toBe(svc.blindIndex('tenant-a', ' syn-member-001 '));
    expect(a).not.toBe(svc.blindIndex('tenant-b', 'SYN-MEMBER-001'));
    expect(a).not.toContain('SYN-MEMBER-001');
    expect((a as string).length).toBeLessThanOrEqual(80); // fits member_id_bidx varchar(80)
  });

  it('with encryption off the transformer passes through and no index is produced', async () => {
    FieldCipherRegistry.clear();
    const t = await memberTransformer();
    expect(t.to('SYN-MEMBER-001')).toBe('SYN-MEMBER-001');
  });
});
