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
 * The clinic owner's own weekly schedule — real Postgres and HTTP. The owner's
 * staff row comes from the owner medical profile, not from "Add staff"; its
 * shifts must go through the SAME `/staff/:id/schedules` endpoints as any
 * other staff member's and be read back from the same place.
 */
describe('Owner work schedules', () => {
  let e2e: E2eApp;
  let owner: OwnerFixture;
  let other: OwnerFixture;
  let branchId: string;
  let otherBranchId: string;
  let classificationId: string;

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

  const branch = async (tenantId: string, name: string): Promise<string> => {
    const rows = await e2e.dataSource.query(
      `INSERT INTO branches ("tenantId", name) VALUES ($1, $2) RETURNING id`,
      [tenantId, name],
    );
    return rows[0].id as string;
  };

  beforeAll(async () => {
    e2e = await createE2eApp();
    owner = await createOwnerFixture(e2e, 'owner-schedules');
    other = await createOwnerFixture(e2e, 'owner-schedules-b');
    branchId = await branch(owner.tenantId, `Main ${randomUUID().slice(0, 6)}`);
    otherBranchId = await branch(other.tenantId, 'Other clinic');
    classificationId = await ensureClassification(
      e2e.dataSource,
      owner.tenantId,
    );
  });

  afterAll(async () => {
    await e2e?.app.close();
  }, 30_000);

  const schedulesOf = async (staffId: string, token = owner.token) => {
    const res = await get(`/staff/${staffId}/schedules`, token);
    return res;
  };

  /** Create → list → edit → list → delete → list, for one staff id. */
  const exerciseSchedule = async (staffId: string) => {
    const created = await send('post', `/staff/${staffId}/schedules`, {
      branchId,
      dayOfWeek: 1,
      startTime: '09:00',
      endTime: '13:00',
      isActive: true,
    });
    expect({ status: created.status, body: created.body }).toMatchObject({
      status: 201,
    });
    const scheduleId = created.body.id as string;

    const listed = await schedulesOf(staffId);
    expect(listed.status).toBe(200);
    expect(listed.body.map((s: { id: string }) => s.id)).toEqual([scheduleId]);
    expect(listed.body[0]).toMatchObject({
      day_of_week: 1,
      branch: { id: branchId },
    });

    const edited = await send(
      'patch',
      `/staff/${staffId}/schedules/${scheduleId}`,
      { startTime: '10:00', endTime: '14:00' },
    );
    expect(edited.status).toBe(200);
    const afterEdit = await schedulesOf(staffId);
    expect(afterEdit.body[0]).toMatchObject({
      start_time: '10:00:00',
      end_time: '14:00:00',
    });

    const removed = await send(
      'delete',
      `/staff/${staffId}/schedules/${scheduleId}`,
    );
    expect(removed.status).toBe(204);
    const afterDelete = await schedulesOf(staffId);
    expect(afterDelete.body).toEqual([]);
  };

  it('a regular doctor: add, edit and delete a weekly shift', async () => {
    const created = await send('post', '/staff/from-new-user', {
      email: `os-${randomUUID().slice(0, 8)}@example.test`,
      fullName: 'Dr Regular',
      roleSlug: 'doctor',
      professionalTitle: 'PHYSICIAN',
      classificationIds: [classificationId],
    });
    expect(created.status).toBe(201);
    await exerciseSchedule(created.body.profile.id as string);
  });

  it('the owner: add, edit and delete their own weekly shift', async () => {
    const enabled = await send('put', '/staff/me/medical-profile', {
      enabled: true,
      professionalTitle: 'SPECIALIST',
      classificationIds: [classificationId],
    });
    expect(enabled.status).toBe(200);
    const staffId = enabled.body.staffId as string;

    // The owner's row is on /app/staff and resolves to the same id.
    const list = await get('/staff?page=1&limit=50');
    expect(list.status).toBe(200);
    expect(list.body.data.map((s: { id: string }) => s.id)).toContain(staffId);
    const detail = await get(`/staff/${staffId}`);
    expect(detail.status).toBe(200);

    await exerciseSchedule(staffId);

    // No second profile for the owner.
    const rows = await e2e.dataSource.query(
      `SELECT COUNT(*)::int AS c FROM staff_profiles WHERE user_id = $1`,
      [owner.userId],
    );
    expect(rows[0].c).toBe(1);
  });

  /**
   * The owner's staff row has no `branch_users` row (the owner medical
   * profile never creates one, and must not: an assignment would confine the
   * owner's queue and clinical-visit access). Their shift alone must place
   * them at the branch for every branch-filtered staff read.
   */
  describe('branch-filtered staff lists', () => {
    let ownerStaffId: string;
    let secondBranchId: string;

    const idsAt = async (query: string, token = owner.token) => {
      const res = await get(`/staff?page=1&limit=50&${query}`, token);
      expect(res.status).toBe(200);
      return (res.body.data as Array<{ id: string }>).map((s) => s.id);
    };

    const branchManagerToken = async (atBranch: string): Promise<string> => {
      const rows = await e2e.dataSource.query(
        `INSERT INTO users ("tenantId", email, full_name, is_active)
         VALUES ($1, $2, 'Branch Manager', true) RETURNING id`,
        [owner.tenantId, `bm-${randomUUID().slice(0, 8)}@example.test`],
      );
      const userId = rows[0].id as string;
      await grantSystemRole(e2e, userId, 'branch_manager');
      await e2e.dataSource.query(
        `INSERT INTO branch_users ("tenantId", "branchId", "userId", is_primary)
         VALUES ($1, $2, $3, true)`,
        [owner.tenantId, atBranch, userId],
      );
      return e2e.jwt.signAsync(
        { sub: userId, tenantId: owner.tenantId, type: 'access' },
        {
          secret: e2e.config.get<string>(
            'JWT_ACCESS_SECRET',
            'dev-access-secret',
          ),
          expiresIn: '15m',
        },
      );
    };

    beforeAll(async () => {
      ownerStaffId = (await get('/staff/me/medical-profile')).body
        .staffId as string;
      secondBranchId = await branch(owner.tenantId, 'Second');
    });

    it('lists the owner at the branch of their shift, and only while it is active', async () => {
      const assigned = await e2e.dataSource.query(
        `SELECT 1 FROM branch_users WHERE "userId" = $1`,
        [owner.userId],
      );
      expect(assigned).toHaveLength(0);
      expect(await idsAt(`branchId=${branchId}`)).not.toContain(ownerStaffId);

      const created = await send('post', `/staff/${ownerStaffId}/schedules`, {
        branchId,
        dayOfWeek: 3,
        startTime: '09:00',
        endTime: '12:00',
      });
      expect(created.status).toBe(201);
      const scheduleId = created.body.id as string;

      expect(await idsAt(`branchId=${branchId}`)).toContain(ownerStaffId);
      // The New Appointment provider picker's query.
      expect(await idsAt(`branchId=${branchId}&bookable=true`)).toContain(
        ownerStaffId,
      );
      // Not at a branch they have no shift at.
      expect(await idsAt(`branchId=${secondBranchId}`)).not.toContain(
        ownerStaffId,
      );

      const paused = await send(
        'patch',
        `/staff/${ownerStaffId}/schedules/${scheduleId}`,
        { isActive: false },
      );
      expect(paused.status).toBe(200);
      expect(await idsAt(`branchId=${branchId}`)).not.toContain(ownerStaffId);

      await send('patch', `/staff/${ownerStaffId}/schedules/${scheduleId}`, {
        isActive: true,
      });
      expect(await idsAt(`branchId=${branchId}`)).toContain(ownerStaffId);

      // Editing the shift to another branch moves the owner with it.
      const moved = await send(
        'patch',
        `/staff/${ownerStaffId}/schedules/${scheduleId}`,
        { branchId: secondBranchId },
      );
      expect(moved.status).toBe(200);
      expect(await idsAt(`branchId=${secondBranchId}`)).toContain(ownerStaffId);
      expect(await idsAt(`branchId=${branchId}`)).not.toContain(ownerStaffId);

      const removed = await send(
        'delete',
        `/staff/${ownerStaffId}/schedules/${scheduleId}`,
      );
      expect(removed.status).toBe(204);
      expect(await idsAt(`branchId=${secondBranchId}`)).not.toContain(
        ownerStaffId,
      );

      // Still no assignment created behind the owner's back.
      const after = await e2e.dataSource.query(
        `SELECT 1 FROM branch_users WHERE "userId" = $1`,
        [owner.userId],
      );
      expect(after).toHaveLength(0);
    });

    it('shows the owner to a branch manager of that branch only', async () => {
      const created = await send('post', `/staff/${ownerStaffId}/schedules`, {
        branchId,
        dayOfWeek: 4,
        startTime: '09:00',
        endTime: '12:00',
      });
      expect(created.status).toBe(201);

      const here = await branchManagerToken(branchId);
      const elsewhere = await branchManagerToken(secondBranchId);
      expect(await idsAt('', here)).toContain(ownerStaffId);
      expect(await idsAt('', elsewhere)).not.toContain(ownerStaffId);
      // A requested branch outside the caller's scope is still refused.
      const refused = await get(
        `/staff?page=1&limit=50&branchId=${branchId}`,
        elsewhere,
      );
      expect(refused.status).toBe(403);
    });

    it('the "filter by doctor" lists include the owner provider only with orMedicalProvider', async () => {
      // The owner still has the active branch shift from the previous test.
      const doctorsOnly = await idsAt('role=doctor');
      expect(doctorsOnly.length).toBeGreaterThan(0); // the regular doctor
      expect(doctorsOnly).not.toContain(ownerStaffId);

      const withProviders = await idsAt('role=doctor&orMedicalProvider=true');
      expect(withProviders).toContain(ownerStaffId);
      for (const id of doctorsOnly) expect(withProviders).toContain(id);

      // The queue board's query: branch AND (doctor OR provider).
      expect(
        await idsAt(`branchId=${branchId}&role=doctor&orMedicalProvider=true`),
      ).toContain(ownerStaffId);
      expect(
        await idsAt(
          `branchId=${secondBranchId}&role=doctor&orMedicalProvider=true`,
        ),
      ).not.toContain(ownerStaffId);

      // Never across clinics.
      expect(
        await idsAt('role=doctor&orMedicalProvider=true', other.token),
      ).not.toContain(ownerStaffId);
    });

    it("never lists another clinic's owner through a branch filter", async () => {
      const foreign = await idsAt(`branchId=${otherBranchId}`, other.token);
      expect(foreign).not.toContain(ownerStaffId);
      const cross = await get(
        `/staff?page=1&limit=50&branchId=${branchId}`,
        other.token,
      );
      expect(cross.status === 200 ? cross.body.data : []).toEqual([]);
    });
  });

  it('keeps an owner schedule inside its clinic', async () => {
    const { body } = await get('/staff/me/medical-profile');
    const staffId = body.staffId as string;
    // Another clinic can neither read nor write it, nor point it at its branch.
    expect((await schedulesOf(staffId, other.token)).status).toBe(404);
    const foreignWrite = await send(
      'post',
      `/staff/${staffId}/schedules`,
      { branchId, dayOfWeek: 2, startTime: '09:00', endTime: '10:00' },
      other.token,
    );
    expect(foreignWrite.status).toBe(404);
    const foreignBranch = await send('post', `/staff/${staffId}/schedules`, {
      branchId: otherBranchId,
      dayOfWeek: 2,
      startTime: '09:00',
      endTime: '10:00',
    });
    expect(foreignBranch.status).toBe(404);
  });
});
