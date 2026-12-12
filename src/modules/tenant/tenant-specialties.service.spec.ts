import { AppError } from '../../common/errors';
import { TenantSpecialtiesService } from './tenant-specialties.service';

/**
 * Settings audit 2026-12-11 (T-04): the clinic picks its own marketplace
 * specialties; a platform-asserted one stays; an approved listing is re-checked.
 */
describe('TenantSpecialtiesService', () => {
  const A = '11111111-1111-4111-8111-111111111111';
  const B = '22222222-2222-4222-8222-222222222222';

  const build = (
    opts: { found?: string[]; current?: string[]; next?: string[] } = {},
  ) => {
    const txQueries: Array<[string, unknown[]]> = [];
    const m = {
      query: jest.fn(async (sql: string, params: unknown[]) => {
        txQueries.push([sql, params]);
        if (sql.startsWith('SELECT "specialtyId"')) {
          const firstRead =
            txQueries.filter(([s]) => s.startsWith('SELECT "specialtyId"'))
              .length === 1;
          const list = firstRead
            ? (opts.current ?? [])
            : (opts.next ?? opts.current ?? []);
          return list.map((id) => ({ specialtyId: id }));
        }
        return [];
      }),
    };
    const dataSource = {
      query: jest.fn(async (sql: string, _params?: unknown[]) => {
        if (sql.includes('FROM specialties WHERE id = ANY')) {
          return (opts.found ?? []).map((id) => ({ id }));
        }
        return [
          {
            id: A,
            slug: 'dentistry',
            name_en: 'Dentistry',
            name_ar: 'أسنان',
            provenance: 'CLINIC',
          },
          {
            id: B,
            slug: 'cardiology',
            name_en: 'Cardiology',
            name_ar: 'قلب',
            provenance: 'ASSERTED',
          },
          {
            id: 'c',
            slug: 'ent',
            name_en: 'ENT',
            name_ar: 'أنف',
            provenance: null,
          },
        ];
      }),
      transaction: jest.fn(async (fn: (mgr: typeof m) => unknown) => fn(m)),
    };
    const audit = { record: jest.fn().mockResolvedValue(undefined) };
    const svc = new TenantSpecialtiesService(
      dataSource as never,
      audit as never,
    );
    return { svc, dataSource, m, txQueries, audit };
  };

  it('lists the catalogue with the selection, marking platform-set entries locked (tenant-scoped join)', async () => {
    const f = build();
    const { items } = await f.svc.list('t1');
    expect(items).toEqual([
      {
        id: A,
        slug: 'dentistry',
        nameEn: 'Dentistry',
        nameAr: 'أسنان',
        selected: true,
        locked: false,
      },
      {
        id: B,
        slug: 'cardiology',
        nameEn: 'Cardiology',
        nameAr: 'قلب',
        selected: true,
        locked: true,
      },
      {
        id: 'c',
        slug: 'ent',
        nameEn: 'ENT',
        nameAr: 'أنف',
        selected: false,
        locked: false,
      },
    ]);
    expect(f.dataSource.query.mock.calls[0][1]).toEqual(['t1']);
  });

  it('refuses an unknown or retired specialty with 422 and writes nothing', async () => {
    const f = build({ found: [A] });
    await expect(f.svc.replace('t1', [A, B], 'u1')).rejects.toBeInstanceOf(
      AppError,
    );
    expect(f.dataSource.transaction).not.toHaveBeenCalled();
  });

  it('replaces the clinic selection: removes unchosen non-ASSERTED rows, inserts the chosen as CLINIC', async () => {
    const f = build({ found: [A], current: [B], next: [A, B] });
    await f.svc.replace('t1', [A, A], 'u1');
    const del = f.txQueries.find(([s]) =>
      s.startsWith('DELETE FROM tenant_specialties'),
    );
    expect(del?.[0]).toContain("provenance <> 'ASSERTED'");
    expect(del?.[1]).toEqual(['t1', [A]]);
    const ins = f.txQueries.find(([s]) =>
      s.startsWith('INSERT INTO tenant_specialties'),
    );
    expect(ins?.[0]).toContain("'CLINIC'");
    expect(ins?.[1]).toEqual(['t1', [A]]);
  });

  it('flags an approved listing for re-check and audits when the set changed', async () => {
    const f = build({ found: [A], current: [], next: [A] });
    await f.svc.replace('t1', [A], 'u1');
    expect(
      f.txQueries.some(([s]) => s.includes('SET needs_recheck = true')),
    ).toBe(true);
    expect(f.audit.record).toHaveBeenCalledWith(
      expect.objectContaining({
        tenantId: 't1',
        action: 'tenant.specialties_updated',
        before: { specialtyIds: [] },
        after: { specialtyIds: [A] },
      }),
    );
  });

  it('an unchanged save neither re-checks the listing nor audits', async () => {
    const f = build({ found: [A], current: [A], next: [A] });
    await f.svc.replace('t1', [A], 'u1');
    expect(f.txQueries.some(([s]) => s.includes('needs_recheck'))).toBe(false);
    expect(f.audit.record).not.toHaveBeenCalled();
  });

  it('an empty selection clears the clinic rows without inserting', async () => {
    const f = build({ current: [A], next: [] });
    await f.svc.replace('t1', [], 'u1');
    expect(f.txQueries.some(([s]) => s.startsWith('INSERT'))).toBe(false);
    expect(f.txQueries.some(([s]) => s.startsWith('DELETE'))).toBe(true);
  });
});
