/**
 * Staff → Services: only services in categories the clinic SELECTED
 * (Services → Categories, `service_categories.is_active`) can be listed or
 * assigned — enforced by the API, not merely hidden by the UI. Real Postgres,
 * real HTTP, migration-built database (`node test/setup-e2e-db.js`).
 */
import request from 'supertest';
import { randomUUID } from 'node:crypto';

import {
  createE2eApp,
  createOwnerFixture,
  authHeader,
  grantSystemRole,
  type E2eApp,
  type OwnerFixture,
} from './utils/whatsapp-e2e-app';
import { Tenant } from '../src/entities/SaaS-Core/Tenant';
import { Service } from '../src/entities/Services/Service';
import { StaffProfile } from '../src/entities/Staff/StaffProfile';
import { User } from '../src/entities/Auth&RBAC/User';

const API = '/api/v1';

describe('Staff services — category selection is enforced server-side', () => {
  let e2e: E2eApp;
  let owner: OwnerFixture;
  let staffId: string;
  let selectedCat: string;
  let deselectedCat: string;
  let inSelected: string;
  let inDeselected: string;
  let uncategorised: string;

  const insertCategory = async (name: string, active: boolean, parentId: string | null = null) => {
    const rows = await e2e.dataSource.query(
      `INSERT INTO service_categories ("tenantId", "parentId", name, is_active)
       VALUES ($1, $2, $3, $4) RETURNING id`,
      [owner.tenantId, parentId, name, active],
    );
    return rows[0].id as string;
  };

  const insertService = async (name: string, categoryId: string | null) => {
    const ds = e2e.dataSource;
    const svc = await ds.getRepository(Service).save(
      ds.getRepository(Service).create({
        public_slug: `svc-${Math.random().toString(36).slice(2, 10)}`,
        tenant: { id: owner.tenantId } as Tenant,
        name,
        duration_minutes: 30,
        base_price: 100,
        is_active: true,
      }),
    );
    if (categoryId) {
      await ds.query(`UPDATE services SET "categoryId" = $1 WHERE id = $2`, [categoryId, svc.id]);
    }
    return svc.id;
  };

  const put = (serviceIds: string[]) =>
    request(e2e.app.getHttpServer())
      .put(`${API}/staff/${staffId}/services`)
      .set(...authHeader(owner.token))
      .send({ serviceIds });
  const list = () =>
    request(e2e.app.getHttpServer())
      .get(`${API}/staff/${staffId}/services`)
      .set(...authHeader(owner.token));
  const ids = (res: request.Response): string[] =>
    ((res.body.data ?? res.body) as Array<{ service: { id: string } }>).map((r) => r.service.id).sort();

  beforeAll(async () => {
    e2e = await createE2eApp();
    owner = await createOwnerFixture(e2e, 'staff-svc-category');
    const ds = e2e.dataSource;
    const suffix = randomUUID().slice(0, 8);

    const user = await ds.getRepository(User).save(
      ds.getRepository(User).create({
        tenant: { id: owner.tenantId } as Tenant,
        email: `doc-${suffix}@example.test`,
        full_name: `Dr ${suffix}`,
        is_active: true,
      }),
    );
    await grantSystemRole(e2e, user.id, 'doctor');
    const staff = await ds.getRepository(StaffProfile).save(
      ds.getRepository(StaffProfile).create({
        public_slug: `stf-${Math.random().toString(36).slice(2, 10)}`,
        tenant: { id: owner.tenantId } as Tenant,
        user: { id: user.id } as User,
        title: 'Dr',
        is_available_for_booking: true,
      }),
    );
    staffId = staff.id;

    selectedCat = await insertCategory('Selected', true);
    deselectedCat = await insertCategory('Deselected', false);
    inSelected = await insertService('In selected', selectedCat);
    inDeselected = await insertService('In deselected', deselectedCat);
    uncategorised = await insertService('Uncategorised', null);
  });

  afterAll(async () => {
    await e2e?.app.close();
  }, 30_000);

  it('refuses to assign a service in a deselected category (422) and writes nothing', async () => {
    const res = await put([inSelected, inDeselected]);
    expect(res.status).toBe(422);
    expect(res.body.context?.reason).toBe('CATEGORY_NOT_SELECTED');
    expect(res.body.context?.serviceIds).toEqual([inDeselected]);
    expect(ids(await list())).toEqual([]);
  });

  it('assigns selected-category and uncategorised services', async () => {
    const res = await put([inSelected, uncategorised]);
    expect(res.status).toBe(200);
    expect(ids(await list())).toEqual([inSelected, uncategorised].sort());
  });

  it('hides an assignment the moment its category is deselected, and a later replace KEEPS it', async () => {
    // Deselect the category that `inSelected` lives in AFTER it was assigned.
    await e2e.dataSource.query(`UPDATE service_categories SET is_active = false WHERE id = $1`, [
      selectedCat,
    ]);
    expect(ids(await list())).toEqual([uncategorised]); // stale row is not shown

    // Replacing the set with just the uncategorised service must not destroy
    // the hidden legacy assignment — it returns if the category is re-selected.
    expect((await put([uncategorised])).status).toBe(200);
    const [{ n }] = await e2e.dataSource.query(
      `SELECT count(*)::int AS n FROM staff_services WHERE "staffId" = $1`,
      [staffId],
    );
    expect(n).toBe(2);

    await e2e.dataSource.query(`UPDATE service_categories SET is_active = true WHERE id = $1`, [
      selectedCat,
    ]);
    expect(ids(await list())).toEqual([inSelected, uncategorised].sort());
  });

  it('treats a subcategory under a deselected main category as deselected', async () => {
    const main = await insertCategory('Main off', false);
    const sub = await insertCategory('Sub on', true, main);
    const svc = await insertService('Under sub', sub);
    const res = await put([svc]);
    expect(res.status).toBe(422);
  });
});
