/**
 * F-20 / F-204 — patient identifier encryption, end to end (real Postgres + Redis, real AppModule).
 *
 * Proves: the column holds an `enc:v2:` envelope and never the number; reads are decrypted;
 * uniqueness holds per tenant through the blind index (and not across tenants); exact-match search
 * works; legacy plaintext rows are encrypted by the backfill and stay readable meanwhile; and a
 * data-key rotation keeps every row readable and moves them with `reencrypt`.
 */
import './utils/auth-refresh-env.setup';

process.env.FIELD_ENCRYPTION_MODE = 'on';
process.env.FIELD_ENCRYPTION_LOCAL_KEK = Buffer.alloc(32, 7).toString('base64');
process.env.FIELD_BLIND_INDEX_KEY = Buffer.alloc(32, 9).toString('base64');

import { randomUUID } from 'node:crypto';

import {
  createE2eApp,
  cleanupTenant,
  type E2eApp,
} from './utils/whatsapp-e2e-app';
import {
  createLoginableUser,
  type LoginableUser,
} from './utils/auth-concurrency-fixtures';
import { CustomerService } from '../src/modules/crm/customer.service';
import { FieldEncryptionService } from '../src/common/crypto/field-encryption.service';
import { Customer } from '../src/entities/CRM/Customer';
import { backfill, reencrypt, status } from '../src/field-encryption-run';

describe('Patient identifier encryption (F-20)', () => {
  let e2e: E2eApp;
  let a: LoginableUser;
  let b: LoginableUser;
  let customers: CustomerService;
  let crypto: FieldEncryptionService;

  const raw = async (id: string) =>
    (
      await e2e.dataSource.query(
        `SELECT national_id, national_id_bidx FROM customers WHERE id = $1`,
        [id],
      )
    )[0] as { national_id: string; national_id_bidx: string | null };

  const make = (tenantId: string, nationalId: string, n: number) =>
    customers.create(tenantId, {
      full_name: `Patient ${n}`,
      phone: `+9665${String(10000000 + n).slice(-8)}`,
      email: `p${n}-${randomUUID().slice(0, 6)}@example.test`,
      national_id: nationalId,
    } as never);

  beforeAll(async () => {
    e2e = await createE2eApp();
    customers = e2e.app.get(CustomerService);
    crypto = e2e.app.get(FieldEncryptionService);
    a = await createLoginableUser(e2e, 'fe-a');
    b = await createLoginableUser(e2e, 'fe-b');
  }, 120_000);

  afterAll(async () => {
    await cleanupTenant(e2e, a.tenantId).catch(() => undefined);
    await cleanupTenant(e2e, b.tenantId).catch(() => undefined);
    await e2e.app.close();
  }, 120_000);

  it('stores an envelope and a blind index, never the number; reads decrypt', async () => {
    const c = await make(a.tenantId, '1098765432', 1);
    const row = await raw(c.id);
    expect(row.national_id.startsWith('enc:v2:')).toBe(true);
    expect(row.national_id).not.toContain('1098765432');
    expect(row.national_id_bidx).toMatch(/^v1\.[0-9a-f]{64}$/);
    const loaded = await e2e.dataSource
      .getRepository(Customer)
      .findOneByOrFail({ id: c.id });
    expect(loaded.national_id).toBe('1098765432');
  });

  it('uniqueness holds per tenant through the blind index, case-insensitively, and not across tenants', async () => {
    await make(a.tenantId, 'ab1234567', 2);
    await expect(make(a.tenantId, 'AB1234567', 3)).rejects.toMatchObject({
      code: 'CONFLICT',
    });
    await expect(make(b.tenantId, 'ab1234567', 4)).resolves.toBeDefined();
  });

  it('finds a patient by the exact identifier; a partial identifier no longer matches an encrypted row', async () => {
    const exact = await customers.search(a.tenantId, {
      page: 1,
      limit: 10,
      q: '1098765432',
    } as never);
    expect(exact.data.map((c) => c.national_id)).toContain('1098765432');
    const partial = await customers.search(a.tenantId, {
      page: 1,
      limit: 10,
      q: '10987',
    } as never);
    expect(partial.data.some((c) => c.national_id === '1098765432')).toBe(
      false,
    );
    const otherTenant = await customers.search(b.tenantId, {
      page: 1,
      limit: 10,
      q: '1098765432',
    } as never);
    expect(otherTenant.data).toHaveLength(0);
  });

  it('update keeps the index in step with a changed identifier', async () => {
    const c = await make(a.tenantId, '2000000001', 5);
    const before = (await raw(c.id)).national_id_bidx;
    await customers.update(a.tenantId, c.id, {
      national_id: '2000000002',
    } as never);
    const after = await raw(c.id);
    expect(after.national_id_bidx).not.toBe(before);
    expect(after.national_id_bidx).toBe(
      crypto.blindIndex(a.tenantId, '2000000002'),
    );
    expect(after.national_id.startsWith('enc:v2:')).toBe(true);
  });

  it('backfill encrypts a legacy plaintext row, is idempotent, and the row reads the same throughout', async () => {
    const id = randomUUID();
    await e2e.dataSource.query(
      `INSERT INTO customers (id, "tenantId", full_name, phone, national_id) VALUES ($1, $2, 'Legacy', '+966511111111', '3000000003')`,
      [id, a.tenantId],
    );
    const legacy = await e2e.dataSource
      .getRepository(Customer)
      .findOneByOrFail({ id });
    expect(legacy.national_id).toBe('3000000003'); // plaintext reads through

    const dry = await backfill(e2e.dataSource, crypto, false);
    expect(dry.scanned).toBeGreaterThanOrEqual(1);
    expect((await raw(id)).national_id).toBe('3000000003'); // dry run changed nothing

    const run = await backfill(e2e.dataSource, crypto, true);
    expect(run.conflicts).toBe(0);
    const row = await raw(id);
    expect(row.national_id.startsWith('enc:v2:')).toBe(true);
    expect(row.national_id_bidx).toBe(
      crypto.blindIndex(a.tenantId, '3000000003'),
    );
    expect(
      (await e2e.dataSource.getRepository(Customer).findOneByOrFail({ id }))
        .national_id,
    ).toBe('3000000003');

    const again = await backfill(e2e.dataSource, crypto, true);
    expect(again.scanned).toBe(0);
    const s = await status(e2e.dataSource);
    expect(s.plaintext).toBe(0);
    expect(s.missing_index).toBe(0);
  });

  it('key rotation keeps old rows readable; reencrypt moves them onto the new key', async () => {
    const c = await make(a.tenantId, '4000000004', 6);
    const oldValue = (await raw(c.id)).national_id;
    await crypto.rotateDataKey();
    expect(crypto.isCurrent(oldValue)).toBe(false);
    expect(
      (
        await e2e.dataSource
          .getRepository(Customer)
          .findOneByOrFail({ id: c.id })
      ).national_id,
    ).toBe('4000000004');

    const run = await reencrypt(e2e.dataSource, crypto, true);
    expect(run.updated).toBeGreaterThanOrEqual(1);
    const moved = (await raw(c.id)).national_id;
    expect(crypto.isCurrent(moved)).toBe(true);
    expect(
      (
        await e2e.dataSource
          .getRepository(Customer)
          .findOneByOrFail({ id: c.id })
      ).national_id,
    ).toBe('4000000004');
  });
});
