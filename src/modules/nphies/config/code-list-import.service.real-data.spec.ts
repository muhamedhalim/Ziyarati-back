/**
 * NPHIES spec 020, task T051 — the versioned code-list store against REAL Postgres. SYNTHETIC lists only
 * (invented SYN-nnn placeholders, marked SYNTHETIC in the store, never official codes). Removes what it creates.
 */
import { randomUUID } from 'node:crypto';
import type { DataSource } from 'typeorm';

import { NphiesCode } from '../../../entities/Nphies/NphiesCode';
import { NphiesCodeSystem } from '../../../entities/Nphies/NphiesCodeSystem';
import { ROLE } from '../../../rbac/rbac.constants';
import { SeedDataSource } from '../../../seed/data-source';
import {
  SyntheticCodeListSource,
  syntheticCodes,
} from '../test-support/synthetic-code-list';
import {
  hashCodeList,
  isSyntheticCodeSystem,
  NphiesCodeListImportService,
} from './code-list-import.service';
import type { PlatformWriter } from './payer-registry.service';

describe('NphiesCodeListImportService — real Postgres (T051)', () => {
  let ds: DataSource;
  let svc: NphiesCodeListImportService;
  const suffix = randomUUID().slice(0, 8);
  const uri = `https://example.invalid/synthetic-list-${suffix}`;
  const admin: PlatformWriter = { id: randomUUID(), roles: [ROLE.SUPER_ADMIN] };

  const count = async (version: string) =>
    Number(
      (
        await ds.query(
          `SELECT count(*)::int AS n FROM nphies_codes c JOIN nphies_code_systems s ON s.id = c.code_system_id
            WHERE s.uri = $1 AND s.version = $2`,
          [uri, version],
        )
      )[0].n,
    );

  beforeAll(async () => {
    ds = await SeedDataSource.initialize();
    svc = new NphiesCodeListImportService(
      ds.getRepository(NphiesCodeSystem),
      ds.getRepository(NphiesCode),
      ds,
    );
  });

  afterAll(async () => {
    await ds.query(
      `DELETE FROM nphies_codes WHERE code_system_id IN (SELECT id FROM nphies_code_systems WHERE uri = $1)`,
      [uri],
    );
    await ds.query(`DELETE FROM nphies_code_systems WHERE uri = $1`, [uri]);
    await ds.destroy();
  });

  it('imports a synthetic list as one version, with its hash, and marks it SYNTHETIC', async () => {
    const r = await svc.import(
      admin,
      new SyntheticCodeListSource(uri, '1', syntheticCodes(5)),
    );
    expect(r.status).toBe('IMPORTED');
    expect(r.codeCount).toBe(5);
    expect(r.sourceHash).toHaveLength(64);
    expect(await count('1')).toBe(5);
    const active = await svc.getActiveVersion(uri);
    expect(active?.version).toBe('1');
    expect(active?.sourceHash).toBe(r.sourceHash);
    expect(isSyntheticCodeSystem(active!)).toBe(true);
    expect(active!.title).toContain('SYNTHETIC TEST LIST');
  });

  it('importing the same list twice is a no-op', async () => {
    const again = await svc.import(
      admin,
      new SyntheticCodeListSource(uri, '1', syntheticCodes(5)),
    );
    expect(again.status).toBe('UNCHANGED');
    expect(await count('1')).toBe(5);
    expect(await svc.listVersions(uri)).toHaveLength(1);
  });

  it('refuses the same version with different content: a prior version is immutable', async () => {
    await expect(
      svc.import(
        admin,
        new SyntheticCodeListSource(uri, '1', syntheticCodes(6)),
      ),
    ).rejects.toMatchObject({
      code: 'CONFLICT',
      publicContext: {
        reason: 'NPHIES_CODE_LIST_INVALID',
        detail: 'VERSION_IMMUTABLE',
      },
    });
    expect(await count('1')).toBe(5);
  });

  it('a corrected list is a NEW version; the prior one is untouched and the new one becomes active', async () => {
    const before = await ds.query(
      `SELECT c.id, c.code, c.display_en FROM nphies_codes c JOIN nphies_code_systems s ON s.id = c.code_system_id
        WHERE s.uri = $1 AND s.version = '1' ORDER BY c.code`,
      [uri],
    );
    const r = await svc.import(
      admin,
      new SyntheticCodeListSource(uri, '2', [
        ...syntheticCodes(5),
        { code: 'SYN-006', displayEn: 'Added in version 2' },
      ]),
    );
    expect(r.status).toBe('IMPORTED');
    expect((await svc.getActiveVersion(uri))?.version).toBe('2');
    expect((await svc.listVersions(uri)).map((v) => v.version)).toEqual([
      '2',
      '1',
    ]);
    const after = await ds.query(
      `SELECT c.id, c.code, c.display_en FROM nphies_codes c JOIN nphies_code_systems s ON s.id = c.code_system_id
        WHERE s.uri = $1 AND s.version = '1' ORDER BY c.code`,
      [uri],
    );
    expect(after).toEqual(before); // version 1 is byte-for-byte the same
    expect(await count('2')).toBe(6);
  });

  it('finds only imported codes: a free-text code, an inactive code and a code outside its dates are not found', async () => {
    await svc.import(
      admin,
      new SyntheticCodeListSource(uri, '3', [
        { code: 'SYN-100' },
        { code: 'SYN-INACTIVE', isActive: false },
        { code: 'SYN-DATED', validFrom: '2026-01-01', validTo: '2026-06-30' },
      ]),
    );
    expect((await svc.findCode(uri, 'SYN-100'))?.code).toBe('SYN-100');
    expect((await svc.findCode(uri, ' SYN-100 '))?.code).toBe('SYN-100');
    expect(await svc.findCode(uri, 'A00.0')).toBeNull(); // looks official, is not imported
    expect(await svc.findCode(uri, 'SYN-INACTIVE')).toBeNull();
    expect(
      await svc.findCode(uri, 'SYN-DATED', { onDate: '2026-03-01' }),
    ).not.toBeNull();
    expect(
      await svc.findCode(uri, 'SYN-DATED', { onDate: '2026-07-01' }),
    ).toBeNull();
    expect(
      await svc.findCode(uri, 'SYN-DATED', { onDate: '2025-12-31' }),
    ).toBeNull();
    // an older version is still addressable by name, and does not know the newer code
    expect((await svc.findCode(uri, 'SYN-001', { version: '1' }))?.code).toBe(
      'SYN-001',
    );
    expect(await svc.findCode(uri, 'SYN-006', { version: '1' })).toBeNull();
    expect(await svc.findCode(`${uri}-unknown`, 'SYN-001')).toBeNull();
  });

  it('refuses invalid lists atomically and leaves nothing behind', async () => {
    const bad = (version: string, list: unknown) =>
      svc.import(
        admin,
        new SyntheticCodeListSource(uri, version, list as never),
      );
    const before = (await svc.listVersions(uri)).length;
    await expect(bad('x1', [])).rejects.toMatchObject({
      publicContext: { detail: 'EMPTY_LIST' },
    });
    await expect(
      bad('x2', [{ code: 'A' }, { code: 'A' }]),
    ).rejects.toMatchObject({
      publicContext: { detail: 'DUPLICATE_CODE' },
    });
    await expect(bad('x3', [{ code: ' ' }])).rejects.toMatchObject({
      publicContext: { detail: 'CODE_EMPTY' },
    });
    await expect(
      bad('x4', [{ code: 'A', validFrom: '2026-02-30x' }]),
    ).rejects.toMatchObject({
      publicContext: { detail: 'DATE_INVALID' },
    });
    await expect(
      bad('x5', [
        { code: 'A', validFrom: '2026-12-01', validTo: '2026-01-01' },
      ]),
    ).rejects.toMatchObject({ publicContext: { detail: 'PERIOD_INVALID' } });
    await expect(bad(' ', [{ code: 'A' }])).rejects.toMatchObject({
      publicContext: { detail: 'VERSION_MISSING' },
    });
    expect((await svc.listVersions(uri)).length).toBe(before);
  });

  it('only a platform super admin can import', async () => {
    for (const roles of [
      [ROLE.OWNER],
      [ROLE.PLATFORM_SUPPORT],
      [ROLE.RECEPTIONIST],
      [],
    ]) {
      await expect(
        svc.import(
          { id: randomUUID(), roles },
          new SyntheticCodeListSource(uri, 'denied', syntheticCodes(1)),
        ),
      ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    }
    await expect(
      svc.import(
        undefined as never,
        new SyntheticCodeListSource(uri, 'denied', syntheticCodes(1)),
      ),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(
      (await svc.listVersions(uri)).some((v) => v.version === 'denied'),
    ).toBe(false);
  });

  it('hashes the same content identically regardless of order, and different content differently', () => {
    const a = hashCodeList('u', '1', [{ code: 'B' }, { code: 'A' }]);
    expect(hashCodeList('u', '1', [{ code: 'A' }, { code: ' B ' }])).toBe(a);
    expect(hashCodeList('u', '1', [{ code: 'A' }, { code: 'C' }])).not.toBe(a);
    expect(hashCodeList('u', '2', [{ code: 'A' }, { code: 'B' }])).not.toBe(a);
  });
});
