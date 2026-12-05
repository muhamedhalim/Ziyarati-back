import { ConfigService } from '@nestjs/config';
import { randomBytes } from 'node:crypto';

import {
  FIELD_ENVELOPE_PREFIX,
  FieldEncryptionService,
} from '../../common/crypto/field-encryption.service';
import { FieldCipherRegistry } from '../../common/crypto/field-cipher.registry';
import { loadEntityMetadata } from '../../modules/data-governance/entity-metadata.test-util';

/**
 * Spec 022 (T052, FR-F002) — a family member's document number is stored as an `enc:v2` envelope
 * through the existing FieldEncryptionService seam (like `customers.national_id`), and its blind
 * index is scoped to the patient. Synthetic values only.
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
  await svc.onModuleInit();
  return svc;
}

describe('patient_dependents.national_id at rest (spec 022, T052)', () => {
  afterEach(() => FieldCipherRegistry.clear());

  const transformer = async () => {
    const meta = (await loadEntityMetadata()).find(
      (m) => m.tableName === 'patient_dependents',
    );
    const col = meta?.columns.find((c) => c.databaseName === 'national_id');
    return col?.transformer as {
      to: (v: string) => string;
      from: (v: string) => string;
    };
  };

  it('is written as ciphertext and read back as the number', async () => {
    await service();
    const t = await transformer();
    expect(t).toBeDefined();
    const stored = t.to('1000000008');
    expect(stored.startsWith(FIELD_ENVELOPE_PREFIX)).toBe(true);
    expect(stored).not.toContain('1000000008');
    expect(t.from(stored)).toBe('1000000008');
  });

  it('the blind index of one document differs between patients', async () => {
    const svc = await service();
    expect(svc.blindIndex('patient:a', '1000000008')).not.toBe(
      svc.blindIndex('patient:b', '1000000008'),
    );
  });
});
