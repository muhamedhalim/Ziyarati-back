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

const API = '/api/v1';
const DAY = '2032-06-16'; // a Wednesday
const WEDNESDAY = 3;

/**
 * The clinic owner as a bookable doctor, set up ONLY through the calls the UI
 * makes: the "I provide care myself" card (`PUT /staff/me/medical-profile`),
 * a weekly shift (`POST /staff/:id/schedules`) and the services picked in the
 * edit form (`PUT /staff/:id/services`). No `branch_users` row is written, as
 * in production. Real Postgres and HTTP.
 */
describe('Clinic owner as a bookable provider', () => {
  let e2e: E2eApp;
  let owner: OwnerFixture;
  let rival: OwnerFixture;
  let branchId: string;
  let rivalBranchId: string;
  let customerId: string;
  let ownerStaffId: string;
  let doctorId: string;
  let rivalOwnerStaffId: string;
  const cat: Record<string, string> = {};
  const svc: Record<string, string> = {};

  const server = () => e2e.app.getHttpServer();
  const get = (path: string, token = owner.token) =>
    request(server())
      .get(`${API}${path}`)
      .set(...authHeader(token));
  const send = (
    method: 'post' | 'put' | 'patch',
    path: string,
    body: object,
    token = owner.token,
  ) =>
    request(server())
      [method](`${API}${path}`)
      .set(...authHeader(token))
      .send(body);
  const insert = async (sql: string, params: unknown[]): Promise<string> =>
    (await e2e.dataSource.query(`${sql} RETURNING id`, params))[0].id as string;

  const category = (tenantId: string, name: string, parentId: string | null) =>
    insert(
      `INSERT INTO service_categories ("tenantId", "parentId", name, is_active)
       VALUES ($1, $2, $3, true)`,
      [tenantId, parentId, `${name} ${randomUUID().slice(0, 6)}`],
    );
  const service = (tenantId: string, name: string, categoryId: string | null) =>
    insert(
      `INSERT INTO services ("tenantId", "categoryId", public_slug, name, duration_minutes, base_price, is_active)
       VALUES ($1, $2, $3, $4, 60, 100, true)`,
      [tenantId, categoryId, `svc-${randomUUID().slice(0, 8)}`, name],
    );
  const branch = async (tenantId: string) => {
    const id = await insert(
      `INSERT INTO branches ("tenantId", name, timezone, is_active) VALUES ($1, $2, 'UTC', true)`,
      [tenantId, `Main ${randomUUID().slice(0, 6)}`],
    );
    await e2e.dataSource.query(
      `INSERT INTO working_hours ("tenantId", "branchId", day_of_week, start_time, end_time, is_closed)
       VALUES ($1, $2, $3, '08:00', '18:00', false)`,
      [tenantId, id, WEDNESDAY],
    );
    return id;
  };

  /** Which ids `GET /staff?<query>` (the New Appointment picker's call) returns. */
  const offered = async (query: string, token = owner.token) => {
    const res = await get(
      `/staff?limit=100&branchId=${branchId}&bookable=true&${query}`,
      token,
    );
    expect(res.status).toBe(200);
    return (res.body.data as { id: string }[]).map((s) => s.id);
  };
  const enableOwnerCare = (classificationIds: string[], token = owner.token) =>
    send(
      'put',
      '/staff/me/medical-profile',
      { enabled: true, professionalTitle: 'CONSULTANT', classificationIds },
      token,
    );
  const shift = (staffId: string, atBranch: string, token = owner.token) =>
    send(
      'post',
      `/staff/${staffId}/schedules`,
      {
        branchId: atBranch,
        dayOfWeek: WEDNESDAY,
        startTime: '09:00',
        endTime: '12:00',
      },
      token,
    );

  beforeAll(async () => {
    e2e = await createE2eApp();
    owner = await createOwnerFixture(e2e, 'owner-booking');
    rival = await createOwnerFixture(e2e, 'owner-booking-rival');
    branchId = await branch(owner.tenantId);
    rivalBranchId = await branch(rival.tenantId);
    customerId = await insert(
      `INSERT INTO customers ("tenantId", full_name, phone) VALUES ($1, 'Patient', '+966500000777')`,
      [owner.tenantId],
    );

    cat.derm = await category(owner.tenantId, 'Derm', null);
    cat.laser = await category(owner.tenantId, 'Laser', cat.derm);
    cat.dental = await category(owner.tenantId, 'Dental', null);
    svc.derm = await service(owner.tenantId, 'Skin consult', cat.derm);
    svc.laser = await service(owner.tenantId, 'Laser session', cat.laser);
    svc.dental = await service(owner.tenantId, 'Filling', cat.dental);
    svc.general = await service(owner.tenantId, 'General visit', null);

    // A regular doctor, created the way the Add Staff dialog does.
    const created = await send('post', '/staff/from-new-user', {
      email: `obp-${randomUUID().slice(0, 8)}@example.test`,
      fullName: 'Dr Regular',
      roleSlug: 'doctor',
      professionalTitle: 'PHYSICIAN',
      classificationIds: [cat.dental],
      branchIds: [branchId],
    });
    expect(created.status).toBe(201);
    doctorId = created.body.profile.id as string;
    expect((await shift(doctorId, branchId)).status).toBe(201);
    await send('patch', `/staff/${doctorId}`, { isAvailableForBooking: true });

    // Another clinic's owner, fully configured as a provider.
    const rivalCat = await category(rival.tenantId, 'Derm', null);
    const rivalProfile = await enableOwnerCare([rivalCat], rival.token);
    expect(rivalProfile.status).toBe(200);
    rivalOwnerStaffId = rivalProfile.body.staffId as string;
    expect(
      (await shift(rivalOwnerStaffId, rivalBranchId, rival.token)).status,
    ).toBe(201);
  }, 120_000);

  afterAll(async () => {
    await e2e?.app.close();
  }, 30_000);

  it('an owner without a medical profile is never offered', async () => {
    const own = await get('/staff/me/medical-profile');
    expect(own.body).toMatchObject({ staffId: null, isMedicalProvider: false });
    expect(await offered(`serviceIds=${svc.derm}`)).not.toContain(
      own.body.staffId,
    );
    expect(await offered(`serviceIds=${svc.dental}`)).toEqual([doctorId]);
  });

  it('a configured owner is offered for the services their classifications cover, beside regular doctors', async () => {
    const enabled = await enableOwnerCare([cat.derm]);
    expect(enabled.status).toBe(200);
    ownerStaffId = enabled.body.staffId as string;

    // Profile alone, no working hours at the branch yet: not at this branch.
    expect(await offered(`serviceIds=${svc.derm}`)).not.toContain(ownerStaffId);

    expect((await shift(ownerStaffId, branchId)).status).toBe(201);
    const assigned = await e2e.dataSource.query(
      `SELECT 1 FROM branch_users bu JOIN staff_profiles sp ON sp.user_id = bu."userId" WHERE sp.id = $1`,
      [ownerStaffId],
    );
    expect(assigned).toHaveLength(0);

    expect(await offered(`serviceIds=${svc.derm}`)).toEqual([ownerStaffId]);
    expect(await offered(`serviceIds=${svc.laser}`)).toEqual([ownerStaffId]);
    // Service-specific filtering: the dentist, not the dermatologist owner.
    expect(await offered(`serviceIds=${svc.dental}`)).toEqual([doctorId]);
    expect((await offered(`serviceIds=${svc.general}`)).sort()).toEqual(
      [doctorId, ownerStaffId].sort(),
    );
  });

  it('the services ticked for the owner are what they are booked for — dashboard and public booking agree', async () => {
    const discovery = e2e.app.get(PublicDiscoveryService);
    const publicRoster = async (serviceId: string) =>
      (
        await discovery.listBranchDoctors(owner.tenantId, branchId, {
          serviceIds: [serviceId],
          configuredOnly: true,
        })
      ).map((d: { id: string }) => d.id);

    // Nothing ticked: an uncategorised service is not "configured" publicly.
    expect(await publicRoster(svc.general)).not.toContain(ownerStaffId);

    const saved = await send('put', `/staff/${ownerStaffId}/services`, {
      serviceIds: [svc.laser, svc.general],
    });
    expect(saved.status).toBe(200);

    expect(await offered(`serviceIds=${svc.laser}`)).toEqual([ownerStaffId]);
    expect(await offered(`serviceIds=${svc.general}`)).toContain(ownerStaffId);
    // Once any is ticked, an unticked one is no longer theirs.
    expect(await offered(`serviceIds=${svc.derm}`)).not.toContain(ownerStaffId);
    expect(await publicRoster(svc.laser)).toContain(ownerStaffId);
    expect(await publicRoster(svc.general)).toContain(ownerStaffId);
    expect(await publicRoster(svc.derm)).not.toContain(ownerStaffId);
  });

  it('refuses to tick a service outside the owner’s classifications, and writes nothing', async () => {
    const refused = await send('put', `/staff/${ownerStaffId}/services`, {
      serviceIds: [svc.laser, svc.dental],
    });
    expect(refused.status).toBe(422);
    expect(refused.body.code).toBe('PROVIDER_NOT_COMPATIBLE');
    expect(refused.body.context).toMatchObject({
      reason: 'CLASSIFICATION_MISMATCH',
      serviceIds: [svc.dental],
    });
    const kept = await get(`/staff/${ownerStaffId}/services`);
    expect(
      (kept.body as { service: { id: string } }[])
        .map((l) => l.service.id)
        .sort(),
    ).toEqual([svc.laser, svc.general].sort());
  });

  it('availability follows the owner’s working hours and existing appointments', async () => {
    const windows = async () => {
      const res = await get(
        `/scheduling/availability/windows?branchId=${branchId}&staffId=${ownerStaffId}&date=${DAY}&slotMinutes=60`,
      );
      expect(res.status).toBe(200);
      return (res.body.windows as { startTime: string }[]).map(
        (w) => w.startTime,
      );
    };
    expect(await windows()).toEqual([
      `${DAY}T09:00:00.000Z`,
      `${DAY}T10:00:00.000Z`,
      `${DAY}T11:00:00.000Z`,
    ]);

    const booked = await send('post', '/appointments', {
      branchId,
      customerId,
      staffId: ownerStaffId,
      serviceIds: [svc.laser],
      startAt: `${DAY}T10:00:00.000Z`,
    });
    expect(booked.status).toBe(201);
    expect(await windows()).toEqual([
      `${DAY}T09:00:00.000Z`,
      `${DAY}T11:00:00.000Z`,
    ]);

    const clash = await send('post', '/appointments', {
      branchId,
      customerId,
      staffId: ownerStaffId,
      serviceIds: [svc.laser],
      startAt: `${DAY}T10:00:00.000Z`,
    });
    expect(clash.status).toBe(409);
    // Outside their shift (12:00–13:00): not offered.
    const outside = await get(
      `/scheduling/availability/check?branchId=${branchId}&staffId=${ownerStaffId}&startTime=${DAY}T12:00:00.000Z&endTime=${DAY}T13:00:00.000Z`,
    );
    expect(outside.status).toBe(200);
    expect(outside.body.available).toBe(false);
  });

  it('never returns another clinic’s staff, and refuses another clinic’s branch', async () => {
    const everywhere = await get('/staff?limit=100&bookable=true');
    const ids = (everywhere.body.data as { id: string }[]).map((s) => s.id);
    expect(ids).not.toContain(rivalOwnerStaffId);
    expect(ids).toEqual(expect.arrayContaining([ownerStaffId, doctorId]));

    const foreignBranch = await get(
      `/staff?limit=100&bookable=true&branchId=${rivalBranchId}`,
    );
    const foreignIds =
      foreignBranch.status === 200
        ? (foreignBranch.body.data as { id: string }[]).map((s) => s.id)
        : [];
    expect(foreignIds).not.toContain(rivalOwnerStaffId);

    // The rival owner sees only their own roster.
    const rivalView = await get('/staff?limit=100&bookable=true', rival.token);
    expect((rivalView.body.data as { id: string }[]).map((s) => s.id)).toEqual([
      rivalOwnerStaffId,
    ]);
    // And cannot tick services on this clinic's owner.
    const crossWrite = await send(
      'put',
      `/staff/${ownerStaffId}/services`,
      { serviceIds: [] },
      rival.token,
    );
    expect(crossWrite.status).toBe(404);
  });

  it('changing the owner’s classifications never strands them behind a tick the new ones do not cover', async () => {
    // Ticked inside the current classification (Derm → Laser).
    expect(
      (
        await send('put', `/staff/${ownerStaffId}/services`, {
          serviceIds: [svc.laser],
        })
      ).status,
    ).toBe(200);
    // The owner card replaces the classifications and leaves the tick behind.
    expect((await enableOwnerCare([cat.dental])).status).toBe(200);
    const ticks = await get(`/staff/${ownerStaffId}/services`);
    expect(
      (ticks.body as { service: { id: string } }[]).map((l) => l.service.id),
    ).toEqual([svc.laser]);

    // The stale tick is unbookable, so it no longer restricts the owner.
    expect((await offered(`serviceIds=${svc.dental}`)).sort()).toEqual(
      [doctorId, ownerStaffId].sort(),
    );
    expect(await offered(`serviceIds=${svc.laser}`)).not.toContain(
      ownerStaffId,
    );
    const discovery = e2e.app.get(PublicDiscoveryService);
    const publicRoster = (
      await discovery.listBranchDoctors(owner.tenantId, branchId, {
        serviceIds: [svc.dental],
        configuredOnly: true,
      })
    ).map((d: { id: string }) => d.id);
    expect(publicRoster).toContain(ownerStaffId);

    // The booking write applies the same rule.
    const booked = await send('post', '/appointments', {
      branchId,
      customerId,
      staffId: ownerStaffId,
      serviceIds: [svc.dental],
      startAt: `${DAY}T11:00:00.000Z`,
    });
    expect(booked.status).toBe(201);
    const refused = await send('post', '/appointments', {
      branchId,
      customerId,
      staffId: ownerStaffId,
      serviceIds: [svc.laser],
      startAt: `${DAY}T09:00:00.000Z`,
    });
    expect(refused.status).toBe(422);
    expect(refused.body.code).toBe('PROVIDER_NOT_COMPATIBLE');

    // A covered tick still restricts: ticking an uncategorised service makes
    // it the owner's only configuration again.
    expect(
      (
        await send('put', `/staff/${ownerStaffId}/services`, {
          serviceIds: [svc.general],
        })
      ).status,
    ).toBe(200);
    expect(await offered(`serviceIds=${svc.dental}`)).toEqual([doctorId]);
  });

  it('a disabled owner profile drops out of booking again', async () => {
    expect(
      (await send('put', '/staff/me/medical-profile', { enabled: false }))
        .status,
    ).toBe(200);
    expect(await offered(`serviceIds=${svc.laser}`)).not.toContain(
      ownerStaffId,
    );
    expect(await offered(`serviceIds=${svc.dental}`)).toEqual([doctorId]);
  });
});
