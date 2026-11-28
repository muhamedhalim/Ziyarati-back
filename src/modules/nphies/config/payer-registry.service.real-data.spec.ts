/**
 * NPHIES spec 020, task T048 — the platform payer registry against REAL Postgres: idempotent loading,
 * HIC/TPA linking, atomic refusal, platform-only writes. SYNTHETIC payers only (never real insurers);
 * removes everything it creates.
 */
import { randomUUID } from 'node:crypto';
import type { DataSource } from 'typeorm';

import { NphiesPayer } from '../../../entities/Nphies/NphiesPayer';
import { ROLE } from '../../../rbac/rbac.constants';
import { SeedDataSource } from '../../../seed/data-source';
import {
  NphiesPayerRegistryService,
  type PayerRecord,
  type PlatformWriter,
} from './payer-registry.service';

const SYS = 'https://example.invalid/synthetic-payer-licence';

describe('NphiesPayerRegistryService — real Postgres (T048)', () => {
  let ds: DataSource;
  let svc: NphiesPayerRegistryService;
  const suffix = randomUUID().slice(0, 8);
  const admin: PlatformWriter = { id: randomUUID(), roles: [ROLE.SUPER_ADMIN] };
  const v = (n: string) => `REG-${suffix}-${n}`;

  const hic = (n: string, name = `Synthetic HIC ${n}`): PayerRecord => ({
    licenceSystem: SYS,
    licenceValue: v(n),
    nameEn: name,
    kind: 'HIC',
  });
  const tpa = (n: string, parent: string | null): PayerRecord => ({
    licenceSystem: SYS,
    licenceValue: v(n),
    nameEn: `Synthetic TPA ${n}`,
    nameAr: 'وسيط تجريبي',
    kind: 'TPA',
    parentLicenceSystem: parent ? SYS : null,
    parentLicenceValue: parent ? v(parent) : null,
  });
  const rows = () =>
    ds.query(
      `SELECT licence_value, kind, parent_payer_id, source_list_version, name_en
         FROM nphies_payers WHERE licence_value LIKE $1 ORDER BY licence_value`,
      [`REG-${suffix}-%`],
    );

  beforeAll(async () => {
    ds = await SeedDataSource.initialize();
    svc = new NphiesPayerRegistryService(ds.getRepository(NphiesPayer), ds);
  });

  afterAll(async () => {
    // TPAs first: they point at their HIC.
    await ds.query(
      `DELETE FROM nphies_payers WHERE licence_value LIKE $1 AND kind = 'TPA'`,
      [`REG-${suffix}-%`],
    );
    await ds.query(`DELETE FROM nphies_payers WHERE licence_value LIKE $1`, [
      `REG-${suffix}-%`,
    ]);
    await ds.destroy();
  });

  it('loads a synthetic record set and links a TPA to its HIC', async () => {
    const r = await svc.loadRecords(
      admin,
      'simulated',
      [tpa('t1', 'h1'), hic('h1'), hic('h2')],
      'synthetic-1',
    );
    expect(r).toEqual({ created: 3, updated: 0, unchanged: 0 });
    const out = await rows();
    expect(out.map((x: { licence_value: string }) => x.licence_value)).toEqual([
      v('h1'),
      v('h2'),
      v('t1'),
    ]);
    const [h1] = await ds.query(
      `SELECT id FROM nphies_payers WHERE licence_value = $1`,
      [v('h1')],
    );
    const t1 = out.find(
      (x: { licence_value: string }) => x.licence_value === v('t1'),
    );
    expect(t1.parent_payer_id).toBe(h1.id);
    expect(t1.source_list_version).toBe('synthetic-1');
  });

  it('loading the same record set twice is a no-op', async () => {
    const set = [hic('i1'), tpa('i2', 'i1')];
    expect(
      await svc.loadRecords(admin, 'simulated', set, 'synthetic-2'),
    ).toEqual({
      created: 2,
      updated: 0,
      unchanged: 0,
    });
    const before = await rows();
    expect(
      await svc.loadRecords(admin, 'simulated', set, 'synthetic-2'),
    ).toEqual({
      created: 0,
      updated: 0,
      unchanged: 2,
    });
    expect(await rows()).toEqual(before);
  });

  it('a changed record is updated in place and a new list version is recorded; nothing is deleted', async () => {
    await svc.loadRecords(
      admin,
      'simulated',
      [hic('u1', 'Old name'), hic('u2')],
      'synthetic-3',
    );
    const r = await svc.loadRecords(
      admin,
      'simulated',
      [hic('u1', 'New name')],
      'synthetic-4',
    );
    expect(r).toEqual({ created: 0, updated: 1, unchanged: 0 });
    const out = await rows();
    const u1 = out.find(
      (x: { licence_value: string }) => x.licence_value === v('u1'),
    );
    expect({ name: u1.name_en, version: u1.source_list_version }).toEqual({
      name: 'New name',
      version: 'synthetic-4',
    });
    // u2 is absent from the second set but is still there
    expect(
      out.some((x: { licence_value: string }) => x.licence_value === v('u2')),
    ).toBe(true);
  });

  it('refuses a TPA linked to an unknown HIC, and a TPA linked to another TPA, atomically', async () => {
    const before = await rows();
    await expect(
      svc.loadRecords(
        admin,
        'simulated',
        [hic('a1'), tpa('a2', 'missing')],
        'synthetic-5',
      ),
    ).rejects.toMatchObject({
      code: 'UNPROCESSABLE_ENTITY',
      publicContext: {
        reason: 'NPHIES_PAYER_LINK_UNKNOWN',
        detail: 'PARENT_UNKNOWN',
      },
    });
    await expect(
      svc.loadRecords(
        admin,
        'simulated',
        [hic('b1'), tpa('b2', 'b1'), tpa('b3', 'b2')],
        'synthetic-5',
      ),
    ).rejects.toMatchObject({ publicContext: { detail: 'PARENT_UNKNOWN' } });
    // nothing from either failed load, not even the valid HIC that preceded the bad record
    expect(await rows()).toEqual(before);
  });

  it('refuses malformed record sets', async () => {
    const bad = async (
      records: PayerRecord[],
      version = 'v',
      detail?: string,
    ) =>
      expect(
        svc.loadRecords(admin, 'simulated', records, version),
      ).rejects.toMatchObject({
        publicContext: detail ? { detail } : expect.anything(),
      });
    await bad([hic('d1'), hic('d1')], 'v', 'DUPLICATE_RECORD');
    await bad([{ ...hic('d2'), nameEn: ' ' }], 'v', 'RECORD_INCOMPLETE');
    await bad([hic('d3')], ' ', 'SOURCE_VERSION_MISSING');
    await bad(
      [{ ...hic('d4'), parentLicenceSystem: SYS, parentLicenceValue: v('d1') }],
      'v',
      'HIC_CANNOT_HAVE_PARENT',
    );
    await bad(
      [{ ...tpa('d5', null), parentLicenceSystem: SYS }],
      'v',
      'PARENT_INCOMPLETE',
    );
    await bad([{ ...hic('d6'), kind: 'PAYER' as never }], 'v', 'KIND_INVALID');
  });

  it('keeps simulated and production rows apart', async () => {
    await svc.loadRecords(admin, 'simulated', [hic('e1')], 'synthetic-6');
    await svc.loadRecords(admin, 'production', [hic('e1')], 'synthetic-6');
    expect(
      (await svc.list('simulated')).filter((p) => p.licenceValue === v('e1')),
    ).toHaveLength(1);
    expect(
      (await svc.list('production')).filter((p) => p.licenceValue === v('e1')),
    ).toHaveLength(1);
    expect(await svc.findByLicence('oba', SYS, v('e1'))).toBeNull();
  });

  it('only a platform super admin can write: tenant roles and support are refused and nothing is written', async () => {
    const before = await rows();
    for (const roles of [
      [ROLE.OWNER],
      [ROLE.BRANCH_MANAGER],
      [ROLE.RECEPTIONIST],
      [ROLE.PLATFORM_SUPPORT],
      [],
    ]) {
      await expect(
        svc.loadRecords(
          { id: randomUUID(), roles },
          'simulated',
          [hic('z1')],
          'v',
        ),
      ).rejects.toMatchObject({
        code: 'FORBIDDEN',
        publicContext: { reason: 'NPHIES_REGISTRY_READ_ONLY' },
      });
    }
    await expect(
      svc.loadRecords(undefined as never, 'simulated', [hic('z1')], 'v'),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(await rows()).toEqual(before);
  });

  it('lists active payers for a tenant to read', async () => {
    await svc.loadRecords(admin, 'simulated', [hic('l1')], 'synthetic-7');
    const active = await svc.list('simulated', { activeOnly: true });
    expect(active.some((p) => p.licenceValue === v('l1'))).toBe(true);
  });
});
