import { PublicDiscoveryService } from './public-discovery.service';
import { ErrorCode } from '../../common/errors';

/**
 * Contract C2b — the Marketplace clinic projection. `clinicDetail()`
 * (AI-facing, frozen) is asserted UNTOUCHED (SC-020, `public-discovery.slug-
 * lookup.spec.ts` / `.pagination.spec.ts` already pin its exact shape);
 * this file covers ONLY the new, separate method.
 */

const TENANT = {
  id: 'clinic-1',
  name: 'Noor Dental',
  slug: 'noor-dental',
  logo_url: null,
  contact_phone: '+201000000000',
  default_currency: 'EGP',
  default_timezone: 'Africa/Cairo',
};

const BRANCH_A = { id: 'branch-a', name: 'Maadi', address: 'St 9', phone: null, timezone: 'Africa/Cairo', city_id: 'city-1', city_ar: 'القاهرة', city_en: 'Cairo' };
const BRANCH_B = { id: 'branch-b', name: 'Zamalek', address: 'St 5', phone: null, timezone: 'Africa/Cairo', city_id: null, city_ar: null, city_en: null };

const SERVICE_UNPRICED = { id: 'svc-1', name: 'Cleaning', description: 'Basic cleaning', duration_minutes: 30, base_price: 200 };
const SERVICE_PRICED = { id: 'svc-2', name: 'Whitening', description: null, duration_minutes: 60, base_price: 500 };

function build(opts: {
  tenant?: Record<string, unknown>[];
  branches?: Record<string, unknown>[];
  branchCount?: number;
  services?: Record<string, unknown>[];
  serviceCount?: number;
  doctors?: Record<string, unknown>[];
  doctorCount?: number;
  prices?: Record<string, unknown>[];
  allBranches?: Record<string, unknown>[];
  hours?: Record<string, unknown>[];
  specialties?: Record<string, unknown>[];
}) {
  const query = jest.fn().mockImplementation(async (sql: string) => {
    if (sql.includes('FROM tenants t')) return opts.tenant ?? [];
    if (sql.includes('FROM working_hours wh')) return opts.hours ?? [];
    if (sql.includes('FROM tenant_specialties tsp')) return opts.specialties ?? [];
    if (sql.includes('SELECT COUNT(*)::int AS total FROM branches')) return [{ total: opts.branchCount ?? 0 }];
    if (sql.includes('SELECT COUNT(*)::int AS total FROM services')) return [{ total: opts.serviceCount ?? 0 }];
    if (sql.includes('SELECT COUNT(*)::int AS total FROM staff_profiles')) return [{ total: opts.doctorCount ?? 0 }];
    if (sql.includes('FROM branches b')) return opts.branches ?? [];
    if (sql.includes('FROM services') && sql.includes('duration_minutes')) return opts.services ?? [];
    if (sql.includes('FROM staff_profiles sp')) return opts.doctors ?? [];
    if (sql.includes('FROM service_prices sp')) return opts.prices ?? [];
    if (sql.includes('SELECT id FROM branches')) return opts.allBranches ?? opts.branches ?? [];
    return [];
  });
  const service = new PublicDiscoveryService({ query } as never, {} as never);
  return { service, query };
}

describe('PublicDiscoveryService.marketplaceClinicDetail (C2b)', () => {
  it('404s for an unknown/de-listed clinic', async () => {
    const { service } = build({ tenant: [] });
    await expect(service.marketplaceClinicDetail('nope')).rejects.toMatchObject({
      code: ErrorCode.NOT_FOUND,
    });
  });

  it('returns clinic core fields and never a phone or email (spec 022 v2, FR-P001; contact_email withheld per A1)', async () => {
    const { service } = build({ tenant: [TENANT] });
    const result = await service.marketplaceClinicDetail('noor-dental');
    expect(result.clinic).toEqual({
      id: 'clinic-1',
      name: 'Noor Dental',
      slug: 'noor-dental',
      logoUrl: null,
      currency: 'EGP',
      timezone: 'Africa/Cairo',
      description: { ar: null, en: null },
      coverUrl: null,
      commercialRegistrationNumber: null,
      taxNumber: null,
    });
    expect(result.clinic).not.toHaveProperty('contact_email');
    expect(result.clinic).not.toHaveProperty('email');
  });

  it('v2 response carries no phone key anywhere, even when the clinic and branches have numbers (T036)', async () => {
    const { service, query } = build({
      tenant: [TENANT],
      branches: [{ ...BRANCH_A, phone: '+201111111111', whatsapp_phone: '+201222222222' }],
      allBranches: [BRANCH_A],
    });
    const result = await service.marketplaceClinicDetail('noor-dental');
    expect(JSON.stringify(result)).not.toMatch(/phone|whatsapp|\+20/i);
    // ...and the numbers are not even read.
    const tenantSql = query.mock.calls.find((c) => (c[0] as string).includes('FROM tenants t'))?.[0] as string;
    const branchSql = query.mock.calls.find((c) => (c[0] as string).includes('FROM branches b'))?.[0] as string;
    expect(tenantSql).not.toMatch(/contact_phone/);
    expect(branchSql).not.toMatch(/\.phone/);
  });

  it('shows the listing description and cover only while the listing is APPROVED', async () => {
    const listing = {
      description_ar: '  عيادة أسنان عائلية  ',
      description_en: '',
      cover_storage_key: 'clinic-1/clinic_cover/abc-123.jpg',
    };
    const approved = await build({ tenant: [{ ...TENANT, ...listing, listing_status: 'APPROVED' }] })
      .service.marketplaceClinicDetail('noor-dental');
    expect(approved.clinic.description).toEqual({ ar: 'عيادة أسنان عائلية', en: null });
    expect(approved.clinic.coverUrl).toBe('/api/v1/public/discovery/clinics/clinic-1/cover?v=abc-123');

    for (const status of ['DRAFT', 'PENDING_REVIEW', 'CHANGES_REQUESTED', null]) {
      const r = await build({ tenant: [{ ...TENANT, ...listing, listing_status: status }] })
        .service.marketplaceClinicDetail('noor-dental');
      expect(r.clinic.description).toEqual({ ar: null, en: null });
      expect(r.clinic.coverUrl).toBeNull();
    }
  });

  it("never turns a cover key outside the clinic's own cover folder into a URL", async () => {
    const r = await build({
      tenant: [{ ...TENANT, listing_status: 'APPROVED', cover_storage_key: 'clinic-2/clinic_cover/x.jpg' }],
    }).service.marketplaceClinicDetail('noor-dental');
    expect(r.clinic.coverUrl).toBeNull();
  });

  it('returns each branch location (both coordinates or null) and its published hours', async () => {
    const { service, query } = build({
      tenant: [TENANT],
      branches: [
        { ...BRANCH_A, latitude: '24.7136000', longitude: '46.6753000' },
        { ...BRANCH_B, latitude: null, longitude: null },
      ],
      allBranches: [BRANCH_A, BRANCH_B],
      hours: [
        { branch_id: 'branch-a', day_of_week: 0, start_time: '09:00:00', end_time: '13:00:00', is_closed: false },
        { branch_id: 'branch-a', day_of_week: 0, start_time: '16:00:00', end_time: '21:00:00', is_closed: false },
        { branch_id: 'branch-a', day_of_week: 5, start_time: '00:00:00', end_time: '00:00:00', is_closed: true },
      ],
    });
    const result = await service.marketplaceClinicDetail('noor-dental');
    const [a, b] = result.branches.items;
    expect(a.location).toEqual({ lat: 24.7136, lng: 46.6753 });
    expect(a.hours).toEqual([
      { dayOfWeek: 0, open: '09:00', close: '13:00', closed: false },
      { dayOfWeek: 0, open: '16:00', close: '21:00', closed: false },
      // D1: a weekday the configured branch does not list is closed.
      ...[1, 2, 3, 4, 5, 6].map((dayOfWeek) => ({
        dayOfWeek,
        open: null,
        close: null,
        closed: true,
      })),
    ]);
    expect(b.location).toBeNull();
    expect(b.hours).toEqual([]);
    const hoursCall = query.mock.calls.find((c) => (c[0] as string).includes('FROM working_hours wh'));
    expect(hoursCall?.[1]).toEqual(['clinic-1', ['branch-a', 'branch-b']]);
  });

  it('returns explicit totals and page/pageSize for every collection (P7 — no silent truncation)', async () => {
    const { service } = build({
      tenant: [TENANT],
      branches: [BRANCH_A],
      branchCount: 5,
      services: [SERVICE_UNPRICED],
      serviceCount: 12,
      doctors: [],
      doctorCount: 0,
      allBranches: [BRANCH_A],
    });

    const result = await service.marketplaceClinicDetail('noor-dental');

    expect(result.branches.total).toBe(5);
    expect(result.branches.page).toBe(1);
    expect(result.services.total).toBe(12);
    expect(result.doctors.total).toBe(0);
  });

  it('prices a service with no branch-specific rows at base_price for EVERY active branch of the clinic, not just the current page', async () => {
    const { service } = build({
      tenant: [TENANT],
      branches: [BRANCH_A], // only one branch on this page...
      allBranches: [BRANCH_A, BRANCH_B], // ...but the clinic has two active branches
      services: [SERVICE_UNPRICED],
      prices: [], // no service_prices rows at all
    });

    const result = await service.marketplaceClinicDetail('noor-dental');

    const svc = result.services.items[0];
    expect(svc.prices).toEqual(
      expect.arrayContaining([
        { branchId: 'branch-a', price: 200 },
        { branchId: 'branch-b', price: 200 },
      ]),
    );
    expect(svc.prices).toHaveLength(2);
  });

  it('carries the main category and subcategory of each service, null when uncategorised', async () => {
    const { service } = build({
      tenant: [TENANT],
      branches: [BRANCH_A],
      services: [
        { ...SERVICE_PRICED, main_category_id: 'cat-1', main_category_name: 'Dental', subcategory_id: 'sub-1', subcategory_name: 'Ortho' },
        SERVICE_UNPRICED,
      ],
    });
    const { items } = (await service.marketplaceClinicDetail('noor-dental')).services;
    expect(items[0]).toMatchObject({ mainCategory: { id: 'cat-1', name: 'Dental' }, subcategory: { id: 'sub-1', name: 'Ortho' } });
    expect(items[1]).toMatchObject({ mainCategory: null, subcategory: null });
  });

  it('prices a service WITH branch-specific rows only at those branches (explicit configuration wins)', async () => {
    const { service } = build({
      tenant: [TENANT],
      branches: [BRANCH_A, BRANCH_B],
      allBranches: [BRANCH_A, BRANCH_B],
      services: [SERVICE_PRICED],
      prices: [{ service_id: 'svc-2', branch_id: 'branch-a', price: 450 }],
    });

    const result = await service.marketplaceClinicDetail('noor-dental');

    expect(result.services.items[0].prices).toEqual([{ branchId: 'branch-a', price: 450 }]);
  });

  it('never returns a single clinic-wide price field — only per-branch prices[]', async () => {
    const { service } = build({
      tenant: [TENANT],
      branches: [BRANCH_A],
      allBranches: [BRANCH_A],
      services: [SERVICE_UNPRICED],
    });

    const result = await service.marketplaceClinicDetail('noor-dental');

    expect(result.services.items[0]).not.toHaveProperty('price');
    expect(result.services.items[0].prices).toBeInstanceOf(Array);
  });

  it('carries services[].slug from public_slug, and null (never invented) when a service has none', async () => {
    const { service } = build({
      tenant: [TENANT],
      branches: [BRANCH_A],
      allBranches: [BRANCH_A],
      services: [{ ...SERVICE_UNPRICED, public_slug: 'cleaning' }, { ...SERVICE_PRICED, public_slug: null }],
    });

    const result = await service.marketplaceClinicDetail('noor-dental');

    expect(result.services.items.map((s: { slug: string | null }) => s.slug)).toEqual(['cleaning', null]);
  });

  it('carries doctors[].slug from public_slug, and null when a doctor has none', async () => {
    const { service } = build({
      tenant: [TENANT],
      doctors: [
        { id: 'd1', public_slug: 'dr-sara', name: 'Sara', title: 'Dentist' },
        { id: 'd2', public_slug: null, name: 'Doctor', title: null },
      ],
      doctorCount: 2,
    });

    const result = await service.marketplaceClinicDetail('noor-dental');

    expect(result.doctors.items.map((d: { slug: string | null }) => d.slug)).toEqual(['dr-sara', null]);
  });

  it('returns the clinic specialties from tenant_specialties (active only), and [] when it has none', async () => {
    const { service, query } = build({
      tenant: [TENANT],
      specialties: [{ slug: 'dentistry', name_ar: 'طب الأسنان', name_en: 'Dentistry' }],
    });
    const result = await service.marketplaceClinicDetail('noor-dental');
    expect(result.specialties).toEqual([{ slug: 'dentistry', nameAr: 'طب الأسنان', nameEn: 'Dentistry' }]);
    const sql = query.mock.calls.find((c) => (c[0] as string).includes('FROM tenant_specialties tsp'))?.[0] as string;
    expect(sql).toMatch(/s\.is_active = true/);

    const none = await build({ tenant: [TENANT] }).service.marketplaceClinicDetail('noor-dental');
    expect(none.specialties).toEqual([]);
  });

  it('caps pageSize at 50 and floors page at 1', async () => {
    const { service, query } = build({ tenant: [TENANT] });

    await service.marketplaceClinicDetail('noor-dental', {
      branchesPage: 0,
      branchesPageSize: 999,
    });

    const branchQuery = query.mock.calls.find((c) => (c[0] as string).includes('FROM branches b'));
    expect(branchQuery?.[1]).toEqual(['clinic-1', 50, 0]); // pageSize capped 50, page floored to 1 -> offset 0
  });

  it("resolves by slug OR uuid, exactly like clinicDetail's C2a lookup", async () => {
    const { service, query } = build({ tenant: [TENANT] });
    await service.marketplaceClinicDetail('11111111-1111-1111-1111-111111111111');
    const [sql] = query.mock.calls[0];
    expect(sql).toContain('t.id = $1::uuid');
  });

  it('404s for a blank/whitespace-only idOrSlug (malformed input rejection)', async () => {
    const { service } = build({ tenant: [] });
    await expect(service.marketplaceClinicDetail('   ')).rejects.toMatchObject({
      code: ErrorCode.NOT_FOUND,
    });
  });

  it('applies the ELIGIBLE_CLINIC predicate on the tenant lookup (visibility predicate)', async () => {
    const { service, query } = build({ tenant: [TENANT] });
    await service.marketplaceClinicDetail('noor-dental');
    const tenantQuery = query.mock.calls.find((c) => (c[0] as string).includes('FROM tenants t'));
    expect(tenantQuery?.[0]).toMatch(/t\.approval_status = 'APPROVED'/);
    expect(tenantQuery?.[0]).toMatch(/t\.is_active = true/);
    expect(tenantQuery?.[0]).toMatch(/t\.deleted_at IS NULL/);
    expect(tenantQuery?.[0]).toMatch(/COALESCE\(ts\.public_booking_enabled, false\) = true/);
  });

  it('every sub-collection query excludes soft-deleted/inactive rows (soft-delete exclusion)', async () => {
    const { service, query } = build({
      tenant: [TENANT],
      branches: [BRANCH_A],
      services: [SERVICE_UNPRICED],
      doctors: [],
      allBranches: [BRANCH_A],
    });
    await service.marketplaceClinicDetail('noor-dental');
    const calls = query.mock.calls.map((c) => c[0] as string);

    const branchQuery = calls.find((s) => s.includes('FROM branches b') && s.includes('ORDER BY b.name'));
    expect(branchQuery).toMatch(/b\.is_active = true/);
    expect(branchQuery).toMatch(/b\.deleted_at IS NULL/);

    const serviceQuery = calls.find((s) => s.includes('FROM services') && s.includes('duration_minutes'));
    expect(serviceQuery).toMatch(/is_active = true/);
    expect(serviceQuery).toMatch(/deleted_at IS NULL/);

    const doctorQuery = calls.find((s) => s.includes('FROM staff_profiles sp') && s.includes('ORDER BY name'));
    expect(doctorQuery).toMatch(/sp\.deleted_at IS NULL/);
    expect(doctorQuery).toMatch(/sp\.is_available_for_booking = true/);
  });

  it('clamps services/doctors pagination the same way as branches (pagination bounds, all three collections)', async () => {
    const { service, query } = build({ tenant: [TENANT] });

    await service.marketplaceClinicDetail('noor-dental', {
      servicesPage: -3,
      servicesPageSize: 1000,
      doctorsPage: 0,
      doctorsPageSize: 0,
    });

    const serviceQuery = query.mock.calls.find(
      (c) => (c[0] as string).includes('FROM services') && (c[0] as string).includes('duration_minutes'),
    );
    expect(serviceQuery?.[1]).toEqual(['clinic-1', 50, 0]); // pageSize capped 50, page floored to 1 -> offset 0

    const doctorQuery = query.mock.calls.find(
      (c) => (c[0] as string).includes('FROM staff_profiles sp') && (c[0] as string).includes('ORDER BY name'),
    );
    expect(doctorQuery?.[1]).toEqual(['clinic-1', 1, 0]); // pageSize floored to 1, page floored to 1 -> offset 0
  });
});
