import request from 'supertest';
import { randomUUID } from 'node:crypto';

import {
  authHeader,
  createE2eApp,
  createOwnerFixture,
  type E2eApp,
  type OwnerFixture,
} from './utils/whatsapp-e2e-app';
import { PublicDiscoveryService } from '../src/modules/public-discovery/public-discovery.service';
import { linkClassification } from './utils/medical-profile';

const API = '/api/v1';
const WEDNESDAY = 3;

/**
 * Doctor-specific services on the public surfaces, real Postgres. A doctor shows what the clinic
 * configured for them in ZiyaraTech, and nothing else:
 *  - services ticked on their team-member page (`PUT /staff/:id/services`) — only those;
 *  - none ticked: the services in the classifications picked when they were added
 *    (`POST /staff/from-new-user`). Never every clinic service.
 *
 * Regression: requiring ticked services left every classification-only doctor (the shape "Add Team
 * Member" produces) with an empty list and unbookable online.
 */
describe('Public booking — doctor-specific services', () => {
  let e2e: E2eApp;
  let owner: OwnerFixture;
  let discovery: PublicDiscoveryService;
  let branchId: string;
  let otherBranchId: string;
  const cat: Record<string, string> = {};
  const svc: Record<string, string> = {};
  const staff: Record<string, string> = {};

  const server = () => e2e.app.getHttpServer();
  const send = (method: 'post' | 'put', path: string, body: object) =>
    request(server())
      [method](`${API}${path}`)
      .set(...authHeader(owner.token))
      .send(body);
  const insert = async (sql: string, params: unknown[]): Promise<string> =>
    (await e2e.dataSource.query(`${sql} RETURNING id`, params))[0].id as string;

  const category = (name: string, parentId: string | null) =>
    insert(
      `INSERT INTO service_categories ("tenantId", "parentId", name, is_active)
       VALUES ($1, $2, $3, true)`,
      [owner.tenantId, parentId, `${name} ${randomUUID().slice(0, 6)}`],
    );

  const service = (name: string, categoryId: string | null) =>
    insert(
      `INSERT INTO services ("tenantId", "categoryId", public_slug, name, duration_minutes, base_price, is_active)
       VALUES ($1, $2, $3, $4, 30, 100, true)`,
      [owner.tenantId, categoryId, `svc-${randomUUID().slice(0, 8)}`, name],
    );

  /** The dashboard's "Add Team Member", then (optionally) the member's Services card. */
  const member = async (
    roleSlug: 'doctor' | 'nurse',
    classificationIds: string[],
    tickedServiceIds: string[] = [],
  ) => {
    const res = await send('post', '/staff/from-new-user', {
      email: `ds-${randomUUID().slice(0, 8)}@example.test`,
      fullName: `${roleSlug} ${randomUUID().slice(0, 6)}`,
      roleSlug,
      ...(roleSlug === 'doctor'
        ? { professionalTitle: 'PHYSICIAN', classificationIds }
        : {}),
      branchIds: [branchId],
    });
    expect(res.status).toBe(201);
    const id = res.body.profile.id as string;
    await insert(
      `INSERT INTO staff_schedules ("tenantId", "branchId", "staffId", day_of_week, start_time, end_time, is_active)
       VALUES ($1, $2, $3, $4, '09:00', '18:00', true)`,
      [owner.tenantId, branchId, id, WEDNESDAY],
    );
    await e2e.dataSource.query(
      `UPDATE staff_profiles SET is_available_for_booking = true WHERE id = $1`,
      [id],
    );
    if (tickedServiceIds.length) {
      const assigned = await send('put', `/staff/${id}/services`, {
        serviceIds: tickedServiceIds,
      });
      expect(assigned.status).toBeLessThan(300);
    }
    return id;
  };

  beforeAll(async () => {
    e2e = await createE2eApp();
    discovery = e2e.app.get(PublicDiscoveryService);
    owner = await createOwnerFixture(e2e, 'public-doctor-services');
    const branch = (name: string) =>
      insert(
        `INSERT INTO branches ("tenantId", name, timezone, is_active) VALUES ($1, $2, 'UTC', true)`,
        [owner.tenantId, name],
      );
    branchId = await branch('Main');
    otherBranchId = await branch('Other');
    // The public profile is only served for a clinic that takes public bookings.
    await e2e.dataSource.query(
      `INSERT INTO tenant_settings (tenant_id, public_booking_enabled) VALUES ($1, true)
       ON CONFLICT (tenant_id) DO UPDATE SET public_booking_enabled = true`,
      [owner.tenantId],
    );

    cat.eye = await category('Ophthalmology', null);
    cat.retina = await category('Retina', cat.eye);
    cat.dental = await category('Dental', null);
    svc.eyeExam = await service('Eye exam', cat.eye);
    svc.retina = await service('Retina check', cat.retina);
    svc.filling = await service('Filling', cat.dental);
    svc.general = await service('General visit', null);
    svc.elsewhere = await service('Eye surgery', cat.eye);
    await insert(
      `INSERT INTO service_prices ("tenantId", "serviceId", "branchId", price, is_active)
       VALUES ($1, $2, $3, 900, true)`,
      [owner.tenantId, svc.elsewhere, otherBranchId],
    );

    staff.eye = await member('doctor', [cat.eye]);
    staff.dentist = await member('doctor', [cat.dental]);
    staff.ticked = await member('doctor', [cat.eye], [svc.retina]);
    staff.nurse = await member('nurse', []);
  }, 120_000);

  afterAll(async () => {
    await e2e?.app.close();
  }, 30_000);

  const ids = (rows: { id: string }[]) => rows.map((r) => r.id).sort();
  const bookingList = async (staffId: string) =>
    ids(
      await discovery.listBranchServices(owner.tenantId, branchId, { staffId }),
    );
  const profile = async (staffId: string) => {
    const [row] = await e2e.dataSource.query(
      `SELECT public_slug FROM staff_profiles WHERE id = $1`,
      [staffId],
    );
    return ids((await discovery.doctorDetail(row.public_slug)).services);
  };
  const roster = async (serviceId: string) =>
    ids(
      await discovery.listBranchDoctors(owner.tenantId, branchId, {
        serviceIds: [serviceId],
        configuredOnly: true,
      }),
    );

  it('a classification-only doctor shows the services of that classification, and no others', async () => {
    // Main classification covers its sub; nothing dental, uncategorised or from another branch.
    expect(await bookingList(staff.eye)).toEqual(
      [svc.eyeExam, svc.retina].sort(),
    );
    expect(await profile(staff.eye)).toEqual([svc.eyeExam, svc.retina].sort());
    expect(await bookingList(staff.dentist)).toEqual([svc.filling]);
    expect(await profile(staff.dentist)).toEqual([svc.filling]);
  });

  it('ticking services narrows the doctor to exactly those', async () => {
    expect(await bookingList(staff.ticked)).toEqual([svc.retina]);
    expect(await profile(staff.ticked)).toEqual([svc.retina]);
  });

  it('a provider with neither never gets every clinic service', async () => {
    expect(await bookingList(staff.nurse)).toEqual([]);
  });

  it('the doctor roster for a service agrees with those lists', async () => {
    expect(await roster(svc.eyeExam)).toEqual([staff.eye]);
    expect(await roster(svc.retina)).toEqual([staff.eye, staff.ticked].sort());
    expect(await roster(svc.filling)).toEqual([staff.dentist]);
    expect(await roster(svc.general)).toEqual([]);
  });

  it('each service page lists exactly the doctors whose profile lists that service', async () => {
    const [clinic] = await e2e.dataSource.query(
      `SELECT slug FROM tenants WHERE id = $1`,
      [owner.tenantId],
    );
    const page = async (serviceId: string) => {
      const [row] = await e2e.dataSource.query(
        `SELECT public_slug FROM services WHERE id = $1`,
        [serviceId],
      );
      return ids(
        (await discovery.serviceDetail(clinic.slug, row.public_slug)).doctors,
      );
    };
    expect(await page(svc.eyeExam)).toEqual([staff.eye]);
    expect(await page(svc.retina)).toEqual([staff.eye, staff.ticked].sort());
    expect(await page(svc.filling)).toEqual([staff.dentist]);
    expect(await page(svc.general)).toEqual([]);
    // Offered only at a branch no doctor works at.
    expect(await page(svc.elsewhere)).toEqual([]);
  });

  it('keeps clinic and branch filtering', async () => {
    expect(
      await discovery.listBranchServices(randomUUID(), branchId, {
        staffId: staff.eye,
      }),
    ).toEqual([]);
    // Offered only at the other branch: not in this branch's list for the doctor.
    expect(await bookingList(staff.eye)).not.toContain(svc.elsewhere);
  });

  /** The booking sheet asks for the main category first, then its services. */
  describe('GET /public/booking/services by main category', () => {
    type Row = {
      id: string;
      name: string;
      mainCategory: { id: string; name: string } | null;
    };
    const agentAtBranch = async (branch: string) => {
      const client = request.agent(server());
      await client
        .post(`${API}/public/booking/select/clinic`)
        .send({ clinicId: owner.tenantId })
        .expect(200);
      await client
        .post(`${API}/public/booking/select/branch`)
        .send({ branchId: branch })
        .expect(200);
      return client;
    };
    const listed = async (client: ReturnType<typeof request.agent>) =>
      (await client.get(`${API}/public/booking/services`).expect(200)).body
        .services as Row[];
    const of = (rows: Row[], id: string) => rows.find((r) => r.id === id);

    it('every service carries its one MAIN category (a subcategory resolves to its parent)', async () => {
      const rows = await listed(await agentAtBranch(branchId));
      expect(of(rows, svc.eyeExam)?.mainCategory?.id).toBe(cat.eye);
      expect(of(rows, svc.retina)?.mainCategory?.id).toBe(cat.eye);
      expect(of(rows, svc.filling)?.mainCategory?.id).toBe(cat.dental);
      // No provider is configured for it (uncategorised, ticked for nobody): the sheet never
      // offers it, since `select/service` would refuse it with NO_PROVIDER.
      expect(of(rows, svc.general)).toBeUndefined();
      // Never listed twice, and nothing of the other branch.
      expect(new Set(rows.map((r) => r.id)).size).toBe(rows.length);
      expect(of(rows, svc.elsewhere)).toBeUndefined();
      // At the other branch it IS offered, but no doctor works there: the assistant's list
      // flags it NO_PROVIDER, and the booking sheet does not offer it.
      expect(
        of(await listed(await agentAtBranch(otherBranchId)), svc.elsewhere),
      ).toBeUndefined();
      const flagged = await discovery.listBranchServices(
        owner.tenantId,
        otherBranchId,
        { serviceIds: [svc.elsewhere] },
      );
      expect(flagged).toEqual([
        expect.objectContaining({
          id: svc.elsewhere,
          bookable: false,
          unbookableReason: 'NO_PROVIDER',
        }),
      ]);
      // Services of one category are contiguous.
      const order = rows.map((r) => r.mainCategory?.id ?? null);
      expect(order.filter((c, i) => c !== order[i - 1])).toHaveLength(
        new Set(order).size,
      );
    });

    it('a selected doctor narrows the categories too', async () => {
      const client = await agentAtBranch(branchId);
      await client
        .post(`${API}/public/booking/select/doctor`)
        .send({ staffId: staff.dentist })
        .expect(200);
      const rows = await listed(client);
      expect(rows.map((r) => r.mainCategory?.id)).toEqual([cat.dental]);
    });

    it('choosing a service of another category replaces the first, never adds to it', async () => {
      const client = await agentAtBranch(branchId);
      for (const id of [svc.eyeExam, svc.filling]) {
        await client
          .post(`${API}/public/booking/select/service`)
          .send({ serviceIds: [id] })
          .expect(200);
      }
      const { selection } = (
        await client.get(`${API}/public/booking/selection`).expect(200)
      ).body;
      expect(selection.selectedServiceIds).toEqual([svc.filling]);
      await client
        .post(`${API}/public/booking/select/service`)
        .send({ serviceIds: [svc.filling, svc.filling] })
        .expect(400);
    });

    it('a deselected category takes its services out; more than 50 services are all listed', async () => {
      const big = await category('Aesthetics', null);
      const off = await category('Switched off', null);
      const hidden = await service('Hidden service', off);
      await e2e.dataSource.query(
        `UPDATE service_categories SET is_active = false WHERE id = $1`,
        [off],
      );
      // A doctor of this branch covers the category, so its services are bookable here.
      await linkClassification(e2e.dataSource, owner.tenantId, staff.eye, big);
      // Names sort AFTER every other service: the old 50-row cut dropped these.
      for (let i = 0; i < 60; i++) {
        await service(`Zz aesthetic ${String(i).padStart(2, '0')}`, big);
      }
      const rows = await listed(await agentAtBranch(branchId));
      expect(rows.filter((r) => r.mainCategory?.id === big)).toHaveLength(60);
      expect(of(rows, svc.filling)).toBeDefined();
      expect(of(rows, hidden)).toBeUndefined();
      // The assistants' list is unchanged: capped, and without the new field.
      const plain = await discovery.listBranchServices(
        owner.tenantId,
        branchId,
      );
      expect(plain).toHaveLength(50);
      expect(plain[0]).not.toHaveProperty('mainCategory');
    });
  });
});
