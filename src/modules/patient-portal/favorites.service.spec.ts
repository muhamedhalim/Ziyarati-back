import { AppError } from '../../common/errors';
import { FavoritesService, MAX_FAVORITES } from './favorites.service';

/**
 * Spec 022 (T053) — favourites: only what the public pages offer is added or listed (the shared
 * eligibility predicate is in every query), adding is capped and idempotent, removing works on any
 * stored favourite, and the whole surface is a 404 with the flag off.
 */
describe('FavoritesService', () => {
  const ME = { id: 'pat-1', sid: 's' };

  function build({
    enabled = true,
    offered = [{ tenant_id: 't-1', staff_id: null }] as unknown[],
    count = 0,
  } = {}) {
    const em = {
      query: jest.fn(async (sql: string) => {
        if (sql.includes('COUNT(*)')) return [{ count }];
        return [];
      }),
    };
    const dataSource = {
      query: jest.fn(async (sql: string) => {
        if (
          sql.includes(`"target_type" = 'CLINIC' AND`) &&
          sql.includes('city_ar')
        )
          return [
            {
              id: 't-1',
              slug: 'noor-dental',
              name: 'Noor Dental',
              logo_url: null,
              city_ar: 'الرياض',
              city_en: 'Riyadh',
            },
          ];
        if (
          sql.includes(`"target_type" = 'DOCTOR'`) &&
          sql.includes('clinic_name')
        )
          return [
            {
              public_slug: 'dr-amal',
              full_name: 'Dr. Amal',
              title: 'Dentist',
              clinic_name: 'Noor Dental',
              clinic_slug: 'noor-dental',
            },
          ];
        if (sql.includes('AS "tenant_id"')) return offered;
        return [];
      }),
      transaction: jest.fn(async (work: (e: typeof em) => unknown) => work(em)),
    };
    const config = { get: jest.fn(() => (enabled ? 'true' : undefined)) };
    return {
      service: new FavoritesService(dataSource as never, config as never),
      dataSource,
      em,
    };
  }

  it('is a 404 while the portal flag is off', async () => {
    const { service } = build({ enabled: false });
    await expect(service.list(ME)).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(
      service.add(ME, { type: 'CLINIC', slug: 'noor-dental' }),
    ).rejects.toBeInstanceOf(AppError);
  });

  it('lists clinics and doctors through the public eligibility predicate', async () => {
    const { service, dataSource } = build();
    const view = await service.list(ME);
    expect(view.clinics).toEqual([
      {
        slug: 'noor-dental',
        name: 'Noor Dental',
        logoUrl: null,
        city: { nameAr: 'الرياض', nameEn: 'Riyadh' },
      },
    ]);
    expect(view.doctors[0]).toMatchObject({
      slug: 'dr-amal',
      clinicSlug: 'noor-dental',
    });
    for (const [sql, params] of dataSource.query.mock.calls as unknown as Array<
      [string, unknown[]]
    >) {
      expect(sql).toContain(`t.approval_status = 'APPROVED'`);
      expect(params).toEqual(['pat-1']);
    }
  });

  it('refuses a clinic or doctor the public pages do not offer (404), writing nothing', async () => {
    const { service, em } = build({ offered: [] });
    await expect(
      service.add(ME, { type: 'DOCTOR', slug: 'hidden-doctor' }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(em.query).not.toHaveBeenCalled();
  });

  it('adds idempotently under a per-patient lock', async () => {
    const { service, em } = build({
      offered: [{ tenant_id: 't-1', staff_id: 'sp-1' }],
    });
    await service.add(ME, { type: 'DOCTOR', slug: 'dr-amal' });
    const calls = em.query.mock.calls as unknown as Array<[string, unknown[]]>;
    expect(calls[0][0]).toContain('pg_advisory_xact_lock');
    const insert = calls.find(([sql]) =>
      sql.includes('INSERT INTO "patient_favorites"'),
    );
    expect(insert?.[0]).toContain('ON CONFLICT DO NOTHING');
    expect(insert?.[1]).toEqual(['pat-1', 'DOCTOR', 't-1', 'sp-1']);
  });

  it(`stops at ${MAX_FAVORITES}`, async () => {
    const { service, em } = build({ count: MAX_FAVORITES });
    await expect(
      service.add(ME, { type: 'CLINIC', slug: 'noor-dental' }),
    ).rejects.toMatchObject({ publicContext: { reason: 'FAVORITE_LIMIT' } });
    expect(
      (em.query.mock.calls as Array<[string]>).some(([sql]) =>
        sql.includes('INSERT'),
      ),
    ).toBe(false);
  });

  it('removes any stored favourite by slug, only the caller’s', async () => {
    const { service, dataSource } = build();
    await service.remove(ME, { type: 'CLINIC', slug: 'gone-clinic' });
    await service.remove(ME, { type: 'DOCTOR', slug: 'dr-amal' });
    const deletes = (
      dataSource.query.mock.calls as unknown as Array<[string, unknown[]]>
    ).filter(([sql]) => sql.startsWith('DELETE'));
    expect(deletes).toHaveLength(2);
    for (const [sql, params] of deletes) {
      expect(sql).not.toContain('approval_status');
      expect(params[0]).toBe('pat-1');
    }
  });
});
