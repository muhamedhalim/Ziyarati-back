/**
 * Ziyara Booking, step 2 of 5 — main category first, then its services — and the
 * 422 `NO_PROVIDER` refusal, proven over HTTP against real Postgres.
 *
 *  - The sheet's lists hold only services the selection will accept: a service no
 *    doctor at THIS branch is set up for (or whose only doctor is off online
 *    booking) is neither listed nor counted in a category, while `select/service`
 *    still refuses it — the NO_PROVIDER rule is kept, never bypassed.
 *  - A service WITH an eligible provider is never refused: "bookable" and "the
 *    doctor step has a doctor" are the same predicate, per branch.
 *  - The category is a backend link: the services list is filtered in SQL by main
 *    category (subcategories included), `select/service` refuses a service of
 *    another category, and the booking write enforces the recorded one.
 *  - Every branch answers for itself (its own links, doctors and prices), and the
 *    clinic page lists the same main categories, each service under its branches.
 */
import request from 'supertest';
import { randomUUID } from 'node:crypto';

import {
  cleanupTenant,
  createE2eApp,
  type E2eApp,
} from './utils/whatsapp-e2e-app';
import { FreeAccessOverrideService } from '../src/modules/subscription-billing/free-access-override.service';
import { PublicDiscoveryService } from '../src/modules/public-discovery/public-discovery.service';
import { Tenant } from '../src/entities/SaaS-Core/Tenant';
import { TenantSetting } from '../src/entities/SaaS-Core/TenantSetting';
import { City } from '../src/entities/System&Lookup/City';
import { TenantApprovalStatus } from '../src/entities/enums';
import { linkClassification, PHYSICIAN_PROFILE } from './utils/medical-profile';
import { publicBookingIso } from './utils/public-booking-window';

const API = '/api/v1';
const SUITE = `pbcat-${randomUUID().slice(0, 8)}`;
const SLOT = publicBookingIso(10, 12); // 15:00 Riyadh, inside the 08:00–20:00 shifts

describe('Public booking — categories first, bookable services only (real Postgres)', () => {
  let e2e: E2eApp;
  let discovery: PublicDiscoveryService;
  let tenantId: string;
  let cityId: string;
  const branch: Record<'a' | 'b' | 'closed', string> = {
    a: '',
    b: '',
    closed: '',
  };
  const cat: Record<string, string> = {};
  const svc: Record<string, string> = {};
  const doc: Record<string, string> = {};

  const q = (sql: string, params: unknown[] = []) =>
    e2e.dataSource.query(sql, params);
  const insert = async (sql: string, params: unknown[]): Promise<string> =>
    (await q(`${sql} RETURNING id`, params))[0].id as string;
  /** Unwraps the API envelope, whichever shape it has. */
  const data = (res: request.Response) =>
    (res.body?.data ?? res.body) as Record<string, unknown>;

  const category = (name: string, parentId: string | null = null) =>
    insert(
      `INSERT INTO service_categories ("tenantId", "parentId", name, is_active)
       VALUES ($1, $2, $3, true)`,
      [tenantId, parentId, `${name} ${SUITE}`],
    );
  const service = (name: string, categoryId: string | null) =>
    insert(
      `INSERT INTO services ("tenantId", "categoryId", public_slug, name, duration_minutes, base_price, is_active)
       VALUES ($1, $2, $3, $4, 30, 100, true)`,
      [tenantId, categoryId, `svc-${randomUUID().slice(0, 8)}`, name],
    );
  /** A physician with a classification and a shift every day at ONE branch. */
  const doctor = async (
    name: string,
    classificationId: string,
    at: string,
    onlineBookable = true,
  ) => {
    const userId = await insert(
      `INSERT INTO users ("tenantId", email, full_name, is_active) VALUES ($1, $2, $3, true)`,
      [tenantId, `${name}-${SUITE}@example.test`.toLowerCase(), name],
    );
    const staffId = await insert(
      `INSERT INTO staff_profiles ("tenantId", user_id, public_slug, is_available_for_booking,
                                   is_medical_provider, professional_title)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [
        tenantId,
        userId,
        `dr-${randomUUID().slice(0, 12)}`,
        onlineBookable,
        PHYSICIAN_PROFILE.is_medical_provider,
        PHYSICIAN_PROFILE.professional_title,
      ],
    );
    await linkClassification(
      e2e.dataSource,
      tenantId,
      staffId,
      classificationId,
    );
    for (let day = 0; day < 7; day += 1) {
      await q(
        `INSERT INTO staff_schedules ("tenantId", "branchId", "staffId", day_of_week, start_time, end_time, is_active)
         VALUES ($1, $2, $3, $4, '08:00', '20:00', true)`,
        [tenantId, at, staffId, day],
      );
    }
    return staffId;
  };

  beforeAll(async () => {
    e2e = await createE2eApp();
    discovery = e2e.app.get(PublicDiscoveryService);
    const ds = e2e.dataSource;

    cityId = (
      await ds.getRepository(City).save(
        ds.getRepository(City).create({
          name_en: `Catville ${SUITE}`,
          name_ar: `مدينة ${SUITE}`,
        }),
      )
    ).id;
    const tenant = await ds.getRepository(Tenant).save(
      ds.getRepository(Tenant).create({
        name: `E2E ${SUITE}`,
        slug: `e2e-${SUITE}`,
        contact_email: `${SUITE}@example.test`,
        approval_status: TenantApprovalStatus.APPROVED,
        is_active: true,
      }),
    );
    tenantId = tenant.id;
    await e2e.app.get(FreeAccessOverrideService).grant(tenantId, {
      reason: `e2e ${SUITE}`,
      durationDays: null,
    });
    await ds.getRepository(TenantSetting).save(
      ds.getRepository(TenantSetting).create({
        tenant: { id: tenantId } as Tenant,
        public_booking_enabled: true,
        payment_required: false,
      }),
    );
    for (const key of ['a', 'b'] as const) {
      branch[key] = await insert(
        `INSERT INTO branches ("tenantId", name, address, city_id, is_active, timezone)
         VALUES ($1, $2, '1 Street', $3, true, 'Asia/Riyadh')`,
        [tenantId, `Branch ${key.toUpperCase()} ${SUITE}`, cityId],
      );
    }

    cat.dental = await category('Dental');
    cat.ortho = await category('Orthodontics', cat.dental);
    cat.skin = await category('Skin');
    cat.surgery = await category('Oral Surgery');
    svc.clean = await service('Cleaning', cat.dental);
    svc.braces = await service('Braces', cat.ortho);
    svc.laser = await service('Laser', cat.skin);
    svc.implant = await service('Implant', cat.surgery);

    doc.dentist = await doctor('Dentist', cat.dental, branch.a);
    doc.derm = await doctor('Dermatologist', cat.skin, branch.b);
    // The only Oral Surgery provider is not offered for online booking.
    doc.surgeon = await doctor('Surgeon', cat.surgery, branch.a, false);
  }, 120_000);

  afterAll(async () => {
    const del = (sql: string) => q(sql, [tenantId]).catch(() => undefined);
    for (const table of [
      'appointment_services',
      'appointment_status_logs',
      'appointment_history',
      'payment_links',
      'scheduled_notifications',
      'appointments',
      'staff_schedules',
      'staff_services',
      'staff_service_categories',
      'staff_profiles',
      'service_prices',
      'services',
      'service_categories',
      'customers',
      'branches',
      'audit_logs',
    ]) {
      await del(`DELETE FROM ${table} WHERE "tenantId" = $1`);
    }
    await del(`DELETE FROM users WHERE "tenantId" = $1`);
    await del(`DELETE FROM tenant_settings WHERE tenant_id = $1`);
    await del(`DELETE FROM subscription_usage WHERE tenant_id = $1`);
    await del(`DELETE FROM free_access_overrides WHERE tenant_id = $1`);
    await del(
      `DELETE FROM user_roles WHERE "roleId" IN (SELECT id FROM roles WHERE "tenantId" = $1)`,
    );
    await del(
      `DELETE FROM role_permissions WHERE "roleId" IN (SELECT id FROM roles WHERE "tenantId" = $1)`,
    );
    await del(`DELETE FROM roles WHERE "tenantId" = $1`);
    await cleanupTenant(e2e, tenantId).catch(() => undefined);
    await q(`DELETE FROM cities WHERE id = $1`, [cityId]).catch(
      () => undefined,
    );
    await e2e?.app.close();
  }, 120_000);

  /** A visitor with the clinic and `at` selected. */
  async function visitor(at: string) {
    const client = request.agent(e2e.app.getHttpServer());
    await client
      .post(`${API}/public/booking/select/clinic`)
      .send({ clinicId: tenantId })
      .expect(200);
    await client
      .post(`${API}/public/booking/select/branch`)
      .send({ branchId: at })
      .expect(200);
    const get = async (path: string) =>
      data(await client.get(`${API}/public/booking/${path}`).expect(200));
    const post = (path: string, body: object) =>
      client.post(`${API}/public/booking/${path}`).send(body);
    return { client, get, post };
  }
  const ids = (rows: unknown) =>
    (rows as { id: string }[]).map((r) => r.id).sort();

  describe('only bookable services are offered — per branch', () => {
    it('branch A: Dental only — Skin has no doctor here, Oral Surgery none online', async () => {
      const v = await visitor(branch.a);
      expect((await v.get('categories?scope=branch')).categories).toEqual([
        { id: cat.dental, name: `Dental ${SUITE}`, serviceCount: 2 },
      ]);
      expect(ids((await v.get('services?scope=branch')).services)).toEqual(
        [svc.clean, svc.braces].sort(),
      );
    });

    it('branch B: Skin only', async () => {
      const v = await visitor(branch.b);
      expect((await v.get('categories?scope=branch')).categories).toEqual([
        { id: cat.skin, name: `Skin ${SUITE}`, serviceCount: 1 },
      ]);
    });

    it('NO_PROVIDER is still refused at selection, whatever the client sends', async () => {
      const v = await visitor(branch.a);
      for (const [serviceId, categoryId] of [
        [svc.implant, cat.surgery],
        [svc.laser, cat.skin],
        [svc.laser, undefined],
      ]) {
        const res = await v
          .post('select/service', {
            serviceIds: [serviceId],
            ...(categoryId ? { categoryId } : {}),
          })
          .expect(422);
        expect(JSON.stringify(res.body)).toContain('NO_PROVIDER');
      }
      // The same Laser is bookable where its doctor works.
      await (
        await visitor(branch.b)
      )
        .post('select/service', {
          serviceIds: [svc.laser],
          categoryId: cat.skin,
        })
        .expect(200);
    });

    it('a service with an eligible provider is never refused: bookable ⇔ the doctor step has a doctor', async () => {
      for (const at of [branch.a, branch.b]) {
        const listed = await discovery.listBranchServices(tenantId, at, {
          byCategory: true,
        });
        expect(listed).toHaveLength(4);
        for (const row of listed) {
          const roster = await discovery.listBranchDoctors(tenantId, at, {
            serviceIds: [row.id],
            configuredOnly: true,
          });
          expect({ id: row.name, bookable: row.bookable }).toEqual({
            id: row.name,
            bookable: roster.length > 0,
          });
          if (!row.bookable) expect(row.unbookableReason).toBe('NO_PROVIDER');
        }
      }
    });
  });

  describe('the category is a backend link', () => {
    it('lists only the chosen category, its subcategories included, and nothing of another', async () => {
      const v = await visitor(branch.a);
      const dental = (
        await v.get(`services?scope=branch&categoryId=${cat.dental}`)
      ).services as Array<{
        id: string;
        mainCategory: { id: string };
        subcategory: { id: string; name: string } | null;
      }>;
      expect(ids(dental)).toEqual([svc.clean, svc.braces].sort());
      expect(dental.every((s) => s.mainCategory.id === cat.dental)).toBe(true);
      expect(dental.find((s) => s.id === svc.braces)?.subcategory?.id).toBe(
        cat.ortho,
      );
      expect(
        (await v.get(`services?scope=branch&categoryId=${cat.skin}`)).services,
      ).toEqual([]);
      expect(
        (await v.get(`services?scope=branch&categoryId=uncategorized`))
          .services,
      ).toEqual([]);
      // A malformed category is a validation error, never "everything".
      await v.client
        .get(`${API}/public/booking/services?categoryId=not-a-uuid`)
        .expect(400);
    });

    it('refuses a service outside the chosen category, and records the category with a valid one', async () => {
      const v = await visitor(branch.a);
      const wrong = await v
        .post('select/service', {
          serviceIds: [svc.clean],
          categoryId: cat.skin,
        })
        .expect(422);
      expect(JSON.stringify(wrong.body)).toContain('CATEGORY_MISMATCH');

      await v
        .post('select/service', {
          serviceIds: [svc.braces],
          categoryId: cat.dental,
        })
        .expect(200);
      const sel = (await v.get('selection')).selection as Record<
        string,
        unknown
      >;
      expect(sel.selectedServiceIds).toEqual([svc.braces]);
      expect(sel.selectedCategoryId).toBe(cat.dental);

      // A branch change clears the services and the category with them.
      await v.post('select/branch', { branchId: branch.b }).expect(200);
      const after = (await v.get('selection')).selection as Record<
        string,
        unknown
      >;
      expect(after.selectedServiceIds ?? null).toBeNull();
      expect(after.selectedCategoryId ?? null).toBeNull();
    });

    it('books with the category, and the booking write refuses a category the services are not in', async () => {
      const v = await visitor(branch.a);
      await v
        .post('select/service', {
          serviceIds: [svc.clean],
          categoryId: cat.dental,
        })
        .expect(200);
      await v.post('select/doctor', { staffId: doc.dentist }).expect(200);
      await v.post('select/slot', { startAt: SLOT }).expect(200);

      // Simulates a stale or tampered session: the write itself re-checks the category.
      const setCategory = (categoryId: string) =>
        q(
          `UPDATE ai_conversations
              SET session = jsonb_set(session::jsonb, '{selectedCategoryId}', to_jsonb($1::text))
            WHERE session->>'selectedBranchId' = $2
              AND session->>'selectedStartAt' = $3`,
          [categoryId, branch.a, SLOT],
        );
      await setCategory(cat.skin);
      const patient = {
        fullName: 'Category Patient',
        phone: `+96650${randomUUID().replace(/\D/g, '').padEnd(7, '0').slice(0, 7)}`,
        hasInsurance: false,
      };
      const refused = await v.post('confirm', patient);
      expect(refused.status).toBeGreaterThanOrEqual(400);
      expect(refused.status).toBeLessThan(500);
      expect(
        Number(
          (
            await q(
              `SELECT count(*) AS n FROM appointments WHERE "tenantId" = $1`,
              [tenantId],
            )
          )[0].n,
        ),
      ).toBe(0);

      await setCategory(cat.dental);
      const booked = data(await v.post('confirm', patient).expect(200));
      const [row] = await q(
        `SELECT "branchId", "staffId" FROM appointments WHERE id = $1`,
        [booked.appointmentId],
      );
      expect(row).toEqual({ branchId: branch.a, staffId: doc.dentist });
    }, 60_000);
  });

  // Last: it adds services and a doctor to the fixture above.
  describe('each branch has its own categories and services', () => {
    beforeAll(async () => {
      const link = (serviceId: string, at: string, price: number | null) =>
        insert(
          `INSERT INTO service_prices ("tenantId", "serviceId", "branchId", price, is_active)
           VALUES ($1, $2, $3, $4, true)`,
          [tenantId, serviceId, at, price],
        );
      branch.closed = await insert(
        `INSERT INTO branches ("tenantId", name, address, city_id, is_active, timezone)
         VALUES ($1, $2, '1 Street', $3, false, 'Asia/Riyadh')`,
        [tenantId, `Closed ${SUITE}`, cityId],
      );
      cat.empty = await category('Nutrition');
      cat.off = await category('Deselected');
      await q(`UPDATE service_categories SET is_active = false WHERE id = $1`, [
        cat.off,
      ]);
      // The dentistry of branch B: Dental there too, with one service only B offers.
      await doctor('DentistB', cat.dental, branch.b);
      svc.whitening = await service('Whitening', cat.dental);
      await link(svc.whitening, branch.b, 250);
      // Cleaning is now offered at branch A only.
      await link(svc.clean, branch.a, null);
      svc.hidden = await service('Hidden', cat.off);
      svc.gone = await service('Gone', cat.dental);
      await link(svc.gone, branch.closed, null);
      svc.loose = await service('Loose', null);
    });

    it('the booking step answers per branch, from that branch only', async () => {
      const a = await visitor(branch.a);
      const b = await visitor(branch.b);
      const dental = `services?scope=branch&categoryId=${cat.dental}`;

      expect((await a.get('categories?scope=branch')).categories).toEqual([
        { id: cat.dental, name: `Dental ${SUITE}`, serviceCount: 2 },
      ]);
      expect((await b.get('categories?scope=branch')).categories).toEqual([
        { id: cat.dental, name: `Dental ${SUITE}`, serviceCount: 2 },
        { id: cat.skin, name: `Skin ${SUITE}`, serviceCount: 1 },
      ]);
      expect(ids((await a.get(dental)).services)).toEqual(
        [svc.clean, svc.braces].sort(),
      );
      expect(ids((await b.get(dental)).services)).toEqual(
        [svc.whitening, svc.braces].sort(),
      );
      // A service of the other branch is refused, not only unlisted.
      await b
        .post('select/service', {
          serviceIds: [svc.clean],
          categoryId: cat.dental,
        })
        .expect(422);
    });

    it('a category without services is empty, never replaced by others', async () => {
      const v = await visitor(branch.b);
      expect(
        (await v.get(`services?scope=branch&categoryId=${cat.empty}`)).services,
      ).toEqual([]);
    });

    it('the clinic page lists main categories in order, each service under its own branches', async () => {
      type Item = {
        id: string;
        name: string;
        mainCategory: { id: string } | null;
        subcategory: { id: string } | null;
        prices: { branchId: string; price: number }[];
      };
      const read = async (query = '') =>
        data(
          await request(e2e.app.getHttpServer())
            .get(
              `${API}/public/discovery/marketplace/clinics/e2e-${SUITE}${query}`,
            )
            .expect(200),
        ).services as { items: Item[]; total: number };
      const { items, total } = await read('?servicesPageSize=50');

      // By category, then subcategory; uncategorised last. Not listed: the
      // deselected category's service, and the one only a closed branch offers.
      expect(items.map((s) => s.name)).toEqual([
        'Cleaning',
        'Whitening',
        'Braces',
        'Implant',
        'Laser',
        'Loose',
      ]);
      expect(total).toBe(6);
      expect(items.map((s) => s.mainCategory?.id ?? null)).toEqual([
        cat.dental,
        cat.dental,
        cat.dental,
        cat.surgery,
        cat.skin,
        null,
      ]);
      expect(items[2].subcategory?.id).toBe(cat.ortho);
      expect(items[0].prices).toEqual([{ branchId: branch.a, price: 100 }]);
      expect(items[1].prices).toEqual([{ branchId: branch.b, price: 250 }]);

      // Paging neither repeats nor drops a service.
      const paged = [
        ...(await read('?servicesPage=1&servicesPageSize=4')).items,
        ...(await read('?servicesPage=2&servicesPageSize=4')).items,
      ];
      expect(paged.map((s) => s.id)).toEqual(items.map((s) => s.id));
    });
  });
});
