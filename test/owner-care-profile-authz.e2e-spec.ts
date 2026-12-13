import request from 'supertest';
import { randomUUID } from 'node:crypto';

import {
  authHeader,
  createE2eApp,
  createOwnerFixture,
  grantSystemRole,
  type E2eApp,
  type OwnerFixture,
} from './utils/whatsapp-e2e-app';
import { ensureClassification } from './utils/medical-profile';

const API = '/api/v1';

/**
 * "I provide care myself" belongs to the clinic owner alone — real Postgres and
 * HTTP. Hiding the switch in the UI is not the guard: a doctor or a manager is
 * refused by the API on both doors (`/staff/me/medical-profile` and the
 * `isMedicalProvider` field of `PATCH /staff/:id`), and nothing is written.
 */
describe('Owner care profile — owner only', () => {
  let e2e: E2eApp;
  let owner: OwnerFixture;
  let classificationId: string;
  let ownerStaffId: string;
  let doctorToken: string;
  let managerToken: string;

  const server = () => e2e.app.getHttpServer();
  const call = (
    method: 'get' | 'post' | 'put' | 'patch',
    path: string,
    token: string,
    body?: object,
  ) =>
    request(server())
      [method](`${API}${path}`)
      .set(...authHeader(token))
      .send(body);

  const tokenFor = (userId: string) =>
    e2e.jwt.signAsync(
      { sub: userId, tenantId: owner.tenantId, type: 'access' },
      {
        secret: e2e.config.get<string>(
          'JWT_ACCESS_SECRET',
          'dev-access-secret',
        ),
        expiresIn: '15m',
      },
    );

  const ownerRow = async () =>
    (
      await e2e.dataSource.query(
        `SELECT is_medical_provider, is_available_for_booking, professional_title
           FROM staff_profiles WHERE id = $1`,
        [ownerStaffId],
      )
    )[0] as {
      is_medical_provider: boolean;
      is_available_for_booking: boolean;
      professional_title: string | null;
    };

  beforeAll(async () => {
    e2e = await createE2eApp();
    owner = await createOwnerFixture(e2e, 'owner-care-authz');
    classificationId = await ensureClassification(
      e2e.dataSource,
      owner.tenantId,
    );

    const enabled = await call(
      'put',
      '/staff/me/medical-profile',
      owner.token,
      {
        enabled: true,
        professionalTitle: 'SPECIALIST',
        classificationIds: [classificationId],
      },
    );
    expect(enabled.status).toBe(200);
    ownerStaffId = enabled.body.staffId as string;

    const doctor = await call('post', '/staff/from-new-user', owner.token, {
      email: `oc-doc-${randomUUID().slice(0, 8)}@example.test`,
      fullName: 'Dr Not Owner',
      roleSlug: 'doctor',
      professionalTitle: 'PHYSICIAN',
      classificationIds: [classificationId],
    });
    expect(doctor.status).toBe(201);
    doctorToken = await tokenFor(doctor.body.profile.user.id as string);

    const rows = await e2e.dataSource.query(
      `INSERT INTO users ("tenantId", email, full_name, is_active)
       VALUES ($1, $2, 'Clinic Manager', true) RETURNING id`,
      [owner.tenantId, `oc-mgr-${randomUUID().slice(0, 8)}@example.test`],
    );
    await grantSystemRole(e2e, rows[0].id as string, 'manager');
    managerToken = await tokenFor(rows[0].id as string);
  });

  afterAll(async () => {
    await e2e?.app.close();
  }, 30_000);

  it('a doctor can neither read nor switch the owner care profile', async () => {
    const read = await call('get', '/staff/me/medical-profile', doctorToken);
    expect(read.status).toBe(403);
    const write = await call('put', '/staff/me/medical-profile', doctorToken, {
      enabled: true,
      professionalTitle: 'SPECIALIST',
      classificationIds: [classificationId],
    });
    expect(write.status).toBe(403);
  });

  it('a manager cannot use the owner-only endpoint for themselves', async () => {
    const write = await call('put', '/staff/me/medical-profile', managerToken, {
      enabled: true,
      professionalTitle: 'SPECIALIST',
      classificationIds: [classificationId],
    });
    expect(write.status).toBe(403);
    const managerRows = await e2e.dataSource.query(
      `SELECT COUNT(*)::int AS c FROM staff_profiles sp
         JOIN user_roles ur ON ur."userId" = sp.user_id
         JOIN roles r ON r.id = ur."roleId" AND r.slug = 'manager'
        WHERE sp."tenantId" = $1 AND sp.is_medical_provider = true`,
      [owner.tenantId],
    );
    expect(managerRows[0].c).toBe(0);
  });

  it("a manager cannot switch the owner's care off (or on) through PATCH /staff/:id", async () => {
    const off = await call('patch', `/staff/${ownerStaffId}`, managerToken, {
      isMedicalProvider: false,
    });
    expect(off.status).toBe(403);
    expect(off.body.context?.reason).toBe('OWNER_PROFILE_SELF_ONLY');
    expect(await ownerRow()).toMatchObject({
      is_medical_provider: true,
      is_available_for_booking: true,
    });
  });

  it("a doctor cannot switch the owner's care through PATCH /staff/:id either", async () => {
    const off = await call('patch', `/staff/${ownerStaffId}`, doctorToken, {
      isMedicalProvider: false,
    });
    expect(off.status).toBe(403);
    expect((await ownerRow()).is_medical_provider).toBe(true);
  });

  it('the owner switches their own care off and on, keeping role and account', async () => {
    const off = await call('patch', `/staff/${ownerStaffId}`, owner.token, {
      isMedicalProvider: false,
    });
    expect(off.status).toBe(200);
    expect((await ownerRow()).is_medical_provider).toBe(false);

    const on = await call('put', '/staff/me/medical-profile', owner.token, {
      enabled: true,
    });
    expect(on.status).toBe(200);
    expect(on.body).toMatchObject({
      staffId: ownerStaffId,
      isMedicalProvider: true,
      professionalTitle: 'SPECIALIST',
    });

    const roles = await e2e.dataSource.query(
      `SELECT r.slug FROM user_roles ur JOIN roles r ON r.id = ur."roleId"
        WHERE ur."userId" = $1`,
      [owner.userId],
    );
    expect(roles.map((r: { slug: string }) => r.slug)).toEqual(['owner']);
  });
});
