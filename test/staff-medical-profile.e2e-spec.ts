import request from 'supertest';
import { randomUUID } from 'node:crypto';

import {
  authHeader,
  createE2eApp,
  createOwnerFixture,
  type E2eApp,
  type OwnerFixture,
} from './utils/whatsapp-e2e-app';
import { ensureClassification } from './utils/medical-profile';

const API = '/api/v1';

/**
 * Medical provider profile — real Postgres and HTTP: the doctor rules, the
 * tenant-safe classification links, the staff filters, and the owner opt-in.
 */
describe('Staff medical profile', () => {
  let e2e: E2eApp;
  let owner: OwnerFixture;
  let other: OwnerFixture;
  let main: string;
  let sub: string;
  let unselected: string;
  let foreign: string;

  const server = () => e2e.app.getHttpServer();
  const get = (path: string, token = owner.token) =>
    request(server())
      .get(`${API}${path}`)
      .set(...authHeader(token));
  const send = (
    method: 'post' | 'put' | 'patch' | 'delete',
    path: string,
    body?: object,
    token = owner.token,
  ) =>
    request(server())
      [method](`${API}${path}`)
      .set(...authHeader(token))
      .send(body);

  const category = async (
    name: string,
    active: boolean,
    parentId: string | null,
  ): Promise<string> => {
    const rows = await e2e.dataSource.query(
      `INSERT INTO service_categories ("tenantId", "parentId", name, is_active)
       VALUES ($1, $2, $3, $4) RETURNING id`,
      [owner.tenantId, parentId, name, active],
    );
    return rows[0].id as string;
  };

  const newDoctor = (extra: object = {}) =>
    send('post', '/staff/from-new-user', {
      email: `mp-${randomUUID().slice(0, 8)}@example.test`,
      fullName: `Dr Profile ${randomUUID().slice(0, 6)}`,
      roleSlug: 'doctor',
      ...extra,
    });

  const userCount = async (): Promise<number> =>
    (
      await e2e.dataSource.query(
        `SELECT COUNT(*)::int AS c FROM users WHERE "tenantId" = $1`,
        [owner.tenantId],
      )
    )[0].c as number;

  beforeAll(async () => {
    e2e = await createE2eApp();
    owner = await createOwnerFixture(e2e, 'medical-profile');
    other = await createOwnerFixture(e2e, 'medical-profile-b');
    main = await category(`Skin ${randomUUID().slice(0, 6)}`, true, null);
    sub = await category('Laser', true, main);
    unselected = await category(`Off ${randomUUID().slice(0, 6)}`, false, null);
    foreign = await ensureClassification(e2e.dataSource, other.tenantId);
  });

  afterAll(async () => {
    await e2e?.app.close();
  }, 30_000);

  it('refuses a doctor without a complete profile and creates no account', async () => {
    const before = await userCount();
    for (const extra of [
      {},
      { professionalTitle: 'CONSULTANT' },
      { classificationIds: [sub] },
    ]) {
      const res = await newDoctor(extra);
      expect(res.status).toBe(422);
      expect(res.body.context?.reason).toBe('MEDICAL_PROFILE_REQUIRED');
    }
    for (const id of [unselected, foreign]) {
      const res = await newDoctor({
        professionalTitle: 'CONSULTANT',
        classificationIds: [id],
      });
      expect(res.status).toBe(422);
      expect(res.body.context?.reason).toBe('CATEGORY_NOT_SELECTED');
    }
    expect(await userCount()).toBe(before);
  });

  it('creates a doctor, returns the profile, and filters the list by grade and name', async () => {
    const created = await newDoctor({
      fullName: 'Dr Zainab Filter',
      professionalTitle: 'CONSULTANT',
      classificationIds: [sub],
    });
    expect(created.status).toBe(201);
    const profile = created.body.profile;
    expect(profile).toMatchObject({
      is_medical_provider: true,
      professional_title: 'CONSULTANT',
      classifications: [{ id: sub, name: 'Laser', parent_id: main }],
    });
    expect(profile).not.toHaveProperty('title');

    const listed = async (query: string): Promise<string[]> => {
      const res = await get(`/staff?${query}`);
      expect(res.status).toBe(200);
      return (res.body.data as Array<{ id: string }>).map((s) => s.id);
    };
    expect(await listed('professionalTitle=CONSULTANT')).toContain(profile.id);
    expect(await listed('professionalTitle=PHYSICIAN')).not.toContain(
      profile.id,
    );
    expect(await listed('search=zainab')).toEqual([profile.id]);
    expect(await listed('search=zainab&professionalTitle=SPECIALIST')).toEqual(
      [],
    );
    expect(await listed('isMedicalProvider=false')).not.toContain(profile.id);

    // Replace-all, and never across clinics.
    const replaced = await send('put', `/staff/${profile.id}/classifications`, {
      classificationIds: [main],
    });
    expect(replaced.status).toBe(200);
    expect(
      replaced.body.classifications.map((c: { id: string }) => c.id),
    ).toEqual([main]);
    const refused = await send('put', `/staff/${profile.id}/classifications`, {
      classificationIds: [foreign],
    });
    expect(refused.status).toBe(422);
    const crossTenant = await get(
      `/staff/${profile.id}/classifications`,
      other.token,
    );
    expect(crossTenant.status).toBe(404);

    // Leaving the doctor role clears the profile.
    const converted = await send('patch', `/staff/${profile.id}`, {
      roleSlug: 'nurse',
    });
    expect(converted.status).toBe(200);
    expect(converted.body).toMatchObject({
      is_medical_provider: false,
      professional_title: null,
      classifications: [],
    });
    const rows = await e2e.dataSource.query(
      `SELECT 1 FROM staff_service_categories WHERE "staffId" = $1`,
      [profile.id],
    );
    expect(rows).toHaveLength(0);
  });

  it('refuses a medical profile on a role that cannot hold one', async () => {
    const res = await send('post', '/staff/from-new-user', {
      email: `mp-${randomUUID().slice(0, 8)}@example.test`,
      fullName: 'Nurse Profile',
      roleSlug: 'nurse',
      professionalTitle: 'PHYSICIAN',
      classificationIds: [main],
    });
    expect(res.status).toBe(422);
    expect(res.body.context?.reason).toBe('MEDICAL_PROFILE_NOT_ALLOWED');
  });

  it('lets the owner opt in on their own account, and only switch it off', async () => {
    const before = await userCount();
    const empty = await get('/staff/me/medical-profile');
    expect(empty.body).toMatchObject({
      staffId: null,
      isMedicalProvider: false,
    });

    const incomplete = await send('put', '/staff/me/medical-profile', {
      enabled: true,
    });
    expect(incomplete.status).toBe(422);

    const enabled = await send('put', '/staff/me/medical-profile', {
      enabled: true,
      professionalTitle: 'SPECIALIST',
      classificationIds: [main],
    });
    expect(enabled.status).toBe(200);
    expect(enabled.body).toMatchObject({
      isMedicalProvider: true,
      professionalTitle: 'SPECIALIST',
      isAvailableForBooking: true,
    });
    const staffId = enabled.body.staffId as string;
    expect(await userCount()).toBe(before); // no second account

    // Deleting a staff member deletes the account: refused for the owner (here
    // already as self-removal), and deactivation points at the profile switch.
    const removed = await send('delete', `/staff/${staffId}`);
    expect(removed.status).toBe(403);
    const deactivated = await send('post', `/staff/${staffId}/deactivate`);
    expect(deactivated.status).toBe(409);
    expect(deactivated.body.context?.reason).toBe('OWNER_PROFILE_USE_DISABLE');

    const disabled = await send('put', '/staff/me/medical-profile', {
      enabled: false,
    });
    expect(disabled.body).toMatchObject({
      staffId,
      isMedicalProvider: false,
      isAvailableForBooking: false,
      classifications: [{ id: main }],
    });
    const again = await send('put', '/staff/me/medical-profile', {
      enabled: true,
    });
    expect(again.body).toMatchObject({
      staffId,
      isMedicalProvider: true,
      professionalTitle: 'SPECIALIST',
      isAvailableForBooking: true,
    });
    const profiles = await e2e.dataSource.query(
      `SELECT COUNT(*)::int AS c FROM staff_profiles WHERE "tenantId" = $1 AND id = $2`,
      [owner.tenantId, staffId],
    );
    expect(profiles[0].c).toBe(1);
  });
});
