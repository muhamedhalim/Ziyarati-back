import request from 'supertest';
import { randomUUID } from 'node:crypto';

import {
  authHeader,
  createE2eApp,
  createOwnerFixture,
  type E2eApp,
  type OwnerFixture,
} from './utils/whatsapp-e2e-app';
import { StaffProfile } from '../src/entities/Staff/StaffProfile';
import { AppointmentsService } from '../src/modules/appointment/appointment.service';
import { ProfessionalTitle } from '../src/entities/Staff/professional-title.enum';
import { PublicDiscoveryService } from '../src/modules/public-discovery/public-discovery.service';

const API = '/api/v1';
const DAY = '2032-06-16'; // a Wednesday
const WEDNESDAY = 3;

/**
 * Provider ↔ classification / service compatibility, real Postgres and HTTP:
 * the picker and the booking write must give the same answer.
 */
describe('Provider eligibility', () => {
  let e2e: E2eApp;
  let owner: OwnerFixture;
  let branchId: string;
  let customerId: string;
  const cat: Record<string, string> = {};
  const svc: Record<string, string> = {};
  const staff: Record<string, string> = {};
  let hour = 9;

  const server = () => e2e.app.getHttpServer();
  const get = (path: string) =>
    request(server())
      .get(`${API}${path}`)
      .set(...authHeader(owner.token));
  const send = (method: 'post' | 'put' | 'patch', path: string, body: object) =>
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

  const schedule = (staffId: string) =>
    insert(
      `INSERT INTO staff_schedules ("tenantId", "branchId", "staffId", day_of_week, start_time, end_time, is_active)
       VALUES ($1, $2, $3, $4, '09:00', '18:00', true)`,
      [owner.tenantId, branchId, staffId, WEDNESDAY],
    );

  const member = async (roleSlug: string, extra: object = {}) => {
    const res = await send('post', '/staff/from-new-user', {
      email: `pe-${randomUUID().slice(0, 8)}@example.test`,
      fullName: `${roleSlug} ${randomUUID().slice(0, 6)}`,
      roleSlug,
      branchIds: [branchId],
      ...extra,
    });
    expect(res.status).toBe(201);
    const id = res.body.profile.id as string;
    await schedule(id);
    await e2e.dataSource.query(
      `UPDATE staff_profiles SET is_available_for_booking = true WHERE id = $1`,
      [id],
    );
    return id;
  };

  const doctor = (...classificationIds: string[]) =>
    member('doctor', { professionalTitle: 'PHYSICIAN', classificationIds });

  /** Which of the named fixtures `GET /staff?<query>` offers. */
  const offered = async (query: string): Promise<string[]> => {
    const res = await get(`/staff?limit=100&branchId=${branchId}&${query}`);
    expect(res.status).toBe(200);
    const ids = new Set((res.body.data as { id: string }[]).map((s) => s.id));
    return Object.keys(staff)
      .filter((name) => ids.has(staff[name]))
      .sort();
  };

  const book = (staffId: string, serviceIds: string[]) =>
    send('post', '/appointments', {
      branchId,
      customerId,
      staffId,
      serviceIds,
      startAt: `${DAY}T${String(hour++).padStart(2, '0')}:00:00.000Z`,
    });

  beforeAll(async () => {
    e2e = await createE2eApp();
    owner = await createOwnerFixture(e2e, 'provider-eligibility');
    branchId = await insert(
      `INSERT INTO branches ("tenantId", name, timezone, is_active) VALUES ($1, 'Main', 'UTC', true)`,
      [owner.tenantId],
    );
    await insert(
      `INSERT INTO working_hours ("tenantId", "branchId", day_of_week, start_time, end_time, is_closed)
       VALUES ($1, $2, $3, '09:00', '18:00', false)`,
      [owner.tenantId, branchId, WEDNESDAY],
    );
    customerId = await insert(
      `INSERT INTO customers ("tenantId", full_name, phone) VALUES ($1, 'Patient', '+966500000123')`,
      [owner.tenantId],
    );

    cat.skin = await category('Skin', null);
    cat.laser = await category('Laser', cat.skin);
    cat.dental = await category('Dental', null);
    svc.laser = await service('Laser session', cat.laser);
    svc.derm = await service('Skin consult', cat.skin);
    svc.dental = await service('Filling', cat.dental);
    svc.general = await service('General visit', null);

    staff.skin = await doctor(cat.skin);
    staff.laserOnly = await doctor(cat.laser);
    staff.dentist = await doctor(cat.dental);
    staff.assigned = await doctor(cat.skin);
    await insert(
      `INSERT INTO staff_services ("tenantId", "staffId", "serviceId") VALUES ($1, $2, $3)`,
      [owner.tenantId, staff.assigned, svc.laser],
    );
    staff.nurse = await member('nurse');
    staff.receptionist = await member('receptionist');
  }, 120_000);

  afterAll(async () => {
    await e2e?.app.close();
  }, 30_000);

  it('offers only bookable providers who cover every selected service', async () => {
    expect(await offered('bookable=true')).toEqual([
      'assigned',
      'dentist',
      'laserOnly',
      'nurse',
      'skin',
    ]);
    // A main link covers its subs; a sub link does not cover the main.
    expect(await offered(`serviceIds=${svc.laser}`)).toEqual([
      'assigned',
      'laserOnly',
      'nurse',
      'skin',
    ]);
    expect(await offered(`serviceIds=${svc.derm}`)).toEqual(['nurse', 'skin']);
    expect(await offered(`serviceIds=${svc.laser},${svc.dental}`)).toEqual([
      'nurse',
    ]);
    // Uncategorised: only the assigned-services rule can exclude.
    expect(await offered(`serviceIds=${svc.general}`)).toEqual([
      'dentist',
      'laserOnly',
      'nurse',
      'skin',
    ]);
  });

  it('filters by classification across both levels', async () => {
    const skinFamily = ['assigned', 'laserOnly', 'nurse', 'skin'];
    expect(await offered(`categoryId=${cat.skin}`)).toEqual(skinFamily);
    expect(await offered(`categoryId=${cat.laser}`)).toEqual(skinFamily);
    expect(await offered(`categoryId=${cat.dental}`)).toEqual([
      'dentist',
      'nurse',
    ]);
    expect((await get('/staff?serviceIds=nope')).status).toBe(400);
  });

  it('refuses at booking exactly what the picker hides', async () => {
    const mismatch = await book(staff.dentist, [svc.laser]);
    expect(mismatch.status).toBe(422);
    expect(mismatch.body.code).toBe('PROVIDER_NOT_COMPATIBLE');
    expect(mismatch.body.context?.reason).toBe('CLASSIFICATION_MISMATCH');

    const unassigned = await book(staff.assigned, [svc.derm]);
    expect(unassigned.status).toBe(422);
    expect(unassigned.body.context?.reason).toBe('SERVICE_NOT_ASSIGNED');

    expect((await book(staff.receptionist, [svc.general])).status).toBe(422);
    expect((await book(staff.nurse, [svc.dental])).status).toBe(201);

    const booked = await book(staff.skin, [svc.laser]);
    expect(booked.status).toBe(201);
    const id = booked.body.id as string;

    const reassigned = await send('patch', `/appointments/${id}`, {
      staffId: staff.dentist,
    });
    expect(reassigned.status).toBe(422);
    const swapped = await send('put', `/appointments/${id}/services`, {
      serviceIds: [svc.dental],
    });
    expect(swapped.status).toBe(422);
    const allowed = await send('patch', `/appointments/${id}`, {
      staffId: staff.laserOnly,
    });
    expect(allowed.status).toBe(200);
  });

  it('refuses a waitlist entry for a provider who cannot perform the service', async () => {
    const refused = await send('post', '/waitlist', {
      customerId,
      serviceId: svc.laser,
      preferredStaffId: staff.dentist,
    });
    expect(refused.status).toBe(422);
    const accepted = await send('post', '/waitlist', {
      customerId,
      serviceId: svc.laser,
      preferredStaffId: staff.skin,
    });
    expect(accepted.status).toBe(201);
  });

  it('shows the grade and classifications on the AI and public rosters, and filters by them', async () => {
    const discovery = e2e.app.get(PublicDiscoveryService);
    const named = (rows: { id: string }[]) =>
      Object.keys(staff)
        .filter((name) => rows.some((r) => r.id === staff[name]))
        .sort();
    await e2e.dataSource.query(
      `UPDATE staff_profiles SET professional_title = 'CONSULTANT' WHERE id = $1`,
      [staff.laserOnly],
    );

    const everyone = await discovery.listBranchDoctors(
      owner.tenantId,
      branchId,
    );
    expect(named(everyone)).toEqual([
      'assigned',
      'dentist',
      'laserOnly',
      'nurse',
      'skin',
    ]);
    expect(everyone.find((d) => d.id === staff.laserOnly)).toMatchObject({
      title: 'Consultant',
      professionalTitle: 'CONSULTANT',
      professionalTitleLabel: { en: 'Consultant', ar: 'استشاري' },
      classifications: [{ id: cat.laser, parentName: expect.any(String) }],
    });
    expect(everyone.find((d) => d.id === staff.nurse)).toMatchObject({
      title: null,
      professionalTitle: null,
      classifications: [],
    });

    const consultants = await discovery.listTenantDoctors(owner.tenantId, {
      professionalTitle: ProfessionalTitle.CONSULTANT,
    });
    expect(named(consultants)).toEqual(['laserOnly']);
    // By name, across both levels; only medical providers can match.
    for (const classification of ['skin', 'Laser']) {
      expect(
        named(
          await discovery.listTenantDoctors(owner.tenantId, { classification }),
        ),
      ).toEqual(['assigned', 'laserOnly', 'skin']);
    }
    expect(
      await discovery.listTenantDoctors(owner.tenantId, {
        classification: '%',
      }),
    ).toEqual([]);
    expect(
      await discovery.listProviderClassificationNames(owner.tenantId),
    ).toHaveLength(3);
    expect(
      named(
        await discovery.listBranchDoctors(owner.tenantId, branchId, {
          serviceIds: [svc.derm],
          professionalTitle: ProfessionalTitle.PHYSICIAN,
        }),
      ),
    ).toEqual(['skin']);

    const schedule = await discovery.doctorSchedule(
      owner.tenantId,
      branchId,
      staff.laserOnly,
    );
    expect(schedule.doctor).toMatchObject({ title: 'Consultant' });
    await expect(
      discovery.doctorSchedule(owner.tenantId, branchId, staff.receptionist),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('applies the same identity and eligibility to the public marketplace', async () => {
    const discovery = e2e.app.get(PublicDiscoveryService);
    await e2e.dataSource.query(
      `INSERT INTO tenant_settings (tenant_id, public_booking_enabled) VALUES ($1, true)
       ON CONFLICT (tenant_id) DO UPDATE SET public_booking_enabled = true`,
      [owner.tenantId],
    );
    const [clinic] = await e2e.dataSource.query(
      `SELECT slug FROM tenants WHERE id = $1`,
      [owner.tenantId],
    );
    const found = await discovery.searchDoctors({
      clinicSlug: clinic.slug as string,
      professionalTitle: ProfessionalTitle.CONSULTANT,
    });
    expect(found.total).toBe(1);
    expect(found.items[0]).toMatchObject({
      id: staff.laserOnly,
      professionalTitle: 'CONSULTANT',
    });
    const all = await discovery.searchDoctors({
      clinicSlug: clinic.slug as string,
    });
    expect(all.items.map((d) => d.id)).not.toContain(staff.receptionist);

    const detail = await discovery.doctorDetail(found.items[0].slug);
    expect(detail.classifications.map((c) => c.id)).toEqual([cat.laser]);

    const [service] = await e2e.dataSource.query(
      `SELECT public_slug FROM services WHERE id = $1`,
      [svc.laser],
    );
    await insert(
      `INSERT INTO staff_services ("tenantId", "staffId", "serviceId") VALUES ($1, $2, $3)`,
      [owner.tenantId, staff.dentist, svc.laser],
    );
    // Assigned to the service but not classified for it: not listed under it.
    const page = await discovery.serviceDetail(
      clinic.slug as string,
      service.public_slug as string,
    );
    expect(page.doctors.map((d) => d.id).sort()).toEqual(
      [staff.assigned, staff.laserOnly, staff.skin].sort(),
    );
    const profile = await discovery.marketplaceClinicDetail(
      clinic.slug as string,
      {},
    );
    expect(profile.doctors.items.map((d) => d.id)).not.toContain(
      staff.receptionist,
    );
    await e2e.dataSource.query(
      `DELETE FROM staff_services WHERE "staffId" = $1`,
      [staff.dentist],
    );
  });

  it('names the provider on appointment reads without exposing the account', async () => {
    const appointments = e2e.app.get(AppointmentsService);
    const rows = await appointments.withStaffNames(owner.tenantId, [
      { staff: { id: staff.nurse } as StaffProfile },
      { staff: null },
    ]);
    // What would be serialised: class instances also carry unset (undefined) keys.
    const sent = JSON.parse(JSON.stringify(rows[0].staff!.user)) as object;
    expect(Object.keys(sent).sort()).toEqual(['full_name', 'id']);
    expect(rows[0].staff!.user.full_name).toBeTruthy();
    const other = await appointments.withStaffNames(
      '00000000-0000-4000-8000-000000000000',
      [{ staff: { id: staff.nurse } as StaffProfile }],
    );
    expect(other[0].staff!.user).toBeUndefined();
  });

  it('includes the owner only while their medical profile is enabled', async () => {
    const profile = (body: object) =>
      send('put', '/staff/me/medical-profile', body);
    const enabled = await profile({
      enabled: true,
      professionalTitle: 'CONSULTANT',
      classificationIds: [cat.dental],
    });
    expect(enabled.status).toBe(200);
    staff.owner = enabled.body.staffId as string;
    await schedule(staff.owner);
    const userId = (
      await e2e.dataSource.query(
        `SELECT user_id FROM staff_profiles WHERE id = $1`,
        [staff.owner],
      )
    )[0].user_id as string;
    await insert(
      `INSERT INTO branch_users ("tenantId", "branchId", "userId") VALUES ($1, $2, $3)`,
      [owner.tenantId, branchId, userId],
    );

    expect(await offered(`serviceIds=${svc.dental}`)).toEqual([
      'dentist',
      'nurse',
      'owner',
    ]);
    expect((await book(staff.owner, [svc.dental])).status).toBe(201);

    expect((await profile({ enabled: false })).status).toBe(200);
    expect(await offered('bookable=true')).not.toContain('owner');
    expect((await book(staff.owner, [svc.dental])).status).toBe(422);
  });
});
