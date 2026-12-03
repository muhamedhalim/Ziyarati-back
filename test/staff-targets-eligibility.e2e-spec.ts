/**
 * Who may be given a staff goal — over real HTTP and real Postgres: only
 * holders of the SYSTEM `doctor` / `branch_manager` roles, enforced by the API.
 * Existing goals of anyone else stay untouched and visible, but read-only.
 */
import { randomUUID } from 'node:crypto';
import request from 'supertest';

import {
  createE2eApp,
  createOwnerFixture,
  grantSystemRole,
  authHeader,
  cleanupTenant,
  type E2eApp,
  type OwnerFixture,
} from './utils/whatsapp-e2e-app';

import { Role } from '../src/entities/Auth&RBAC/Role';
import { User } from '../src/entities/Auth&RBAC/User';
import { UserRole } from '../src/entities/Auth&RBAC/UserRole';
import { Tenant } from '../src/entities/SaaS-Core/Tenant';
import { StaffProfile } from '../src/entities/Staff/StaffProfile';
import {
  StaffTarget,
  StaffTargetPeriod,
} from '../src/entities/Staff/StaffTarget';

const API = '/api/v1/staff-targets';
const SUITE = `ste-${randomUUID().slice(0, 8)}`;

interface Member {
  staffId: string;
  userId: string;
  token: string;
}

describe('Staff target eligibility (e2e)', () => {
  let e2e: E2eApp;
  let owner: OwnerFixture;
  let doctor: Member;
  let branchManager: Member;
  let doctorAndNurse: Member;
  const ineligible: Record<string, Member> = {};

  const server = () => e2e.app.getHttpServer();
  const put = (token: string, staffId: string, appointmentTarget = 5) =>
    request(server())
      .put(API)
      .set(...authHeader(token))
      .send({ staffId, periodType: 'MONTHLY', appointmentTarget });
  const list = async (query = '') => {
    const res = await request(server())
      .get(`${API}?periodType=MONTHLY${query}`)
      .set(...authHeader(owner.token))
      .expect(200);
    return (res.body.data ?? res.body) as {
      period: { start: string; end: string };
      items: {
        staff: { id: string };
        eligible: boolean;
        targetId: string | null;
        appointments: { target: number | null };
      }[];
    };
  };

  async function member(name: string, systemRoles: string[]): Promise<Member> {
    const ds = e2e.dataSource;
    const tenant = { id: owner.tenantId } as Tenant;
    const user = await ds.getRepository(User).save({
      tenant,
      email: `${name}-${SUITE}@example.test`,
      full_name: name,
      is_active: true,
    });
    for (const slug of systemRoles) await grantSystemRole(e2e, user.id, slug);
    const profile = await ds.getRepository(StaffProfile).save({
      public_slug: `${name}-${SUITE}`,
      tenant,
      user: { id: user.id } as User,
      is_available_for_booking: false,
    });
    const token = await e2e.jwt.signAsync(
      { sub: user.id, tenantId: owner.tenantId, type: 'access' },
      {
        secret: e2e.config.get<string>(
          'JWT_ACCESS_SECRET',
          'dev-access-secret',
        ),
        expiresIn: '15m',
      },
    );
    return { staffId: profile.id, userId: user.id, token };
  }

  /** A tenant-owned role that merely reuses a system slug. */
  async function grantImpostorRole(userId: string, slug: string) {
    const ds = e2e.dataSource;
    const role = await ds.getRepository(Role).save({
      tenant: { id: owner.tenantId } as Tenant,
      slug,
      name: 'Doctor',
      is_system: false,
    });
    await ds
      .getRepository(UserRole)
      .save({ user: { id: userId } as User, role: { id: role.id } as Role });
  }

  beforeAll(async () => {
    e2e = await createE2eApp();
    owner = await createOwnerFixture(e2e, SUITE);
    doctor = await member('doctor', ['doctor']);
    branchManager = await member('branchmgr', ['branch_manager']);
    doctorAndNurse = await member('both', ['nurse', 'doctor']);
    for (const slug of ['nurse', 'receptionist', 'manager', 'owner']) {
      ineligible[slug] = await member(`x-${slug}`, [slug]);
    }
    ineligible.noRole = await member('x-norole', []);
    ineligible.customDoctor = await member('x-custom', []);
    await grantImpostorRole(ineligible.customDoctor.userId, 'doctor');
  }, 90_000);

  afterAll(async () => {
    if (!e2e) return;
    await e2e.dataSource
      .getRepository(StaffTarget)
      .delete({ tenant_id: owner.tenantId });
    await cleanupTenant(e2e, owner.tenantId);
    await e2e.app.close();
  }, 60_000);

  it('lists only doctors and branch managers', async () => {
    const { items } = await list();
    expect(items.map((i) => i.staff.id).sort()).toEqual(
      [doctor, branchManager, doctorAndNurse].map((m) => m.staffId).sort(),
    );
    expect(items.every((i) => i.eligible)).toBe(true);
  });

  it('creates and modifies goals for eligible staff', async () => {
    for (const m of [doctor, branchManager, doctorAndNurse]) {
      await put(owner.token, m.staffId, 5).expect(200);
      await put(owner.token, m.staffId, 9).expect(200);
    }
    const { items } = await list();
    expect(items.map((i) => i.appointments.target)).toEqual([9, 9, 9]);
  });

  it('refuses every other role on a direct API call and writes nothing', async () => {
    for (const [name, m] of Object.entries(ineligible)) {
      const res = await put(owner.token, m.staffId);
      expect([name, res.status]).toEqual([name, 422]);
      expect(JSON.stringify(res.body)).toContain('STAFF_NOT_TARGET_ELIGIBLE');
      expect(
        await e2e.dataSource
          .getRepository(StaffTarget)
          .count({ where: { staff_id: m.staffId } }),
      ).toBe(0);
      expect((await list(`&staffId=${m.staffId}`)).items).toEqual([]);
    }
  });

  it('an existing goal of an ineligible member survives, read-only', async () => {
    const nurse = ineligible.nurse;
    const { period } = await list();
    const repo = e2e.dataSource.getRepository(StaffTarget);
    const old = await repo.save(
      repo.create({
        tenant_id: owner.tenantId,
        staff_id: nurse.staffId,
        period_type: StaffTargetPeriod.MONTHLY,
        period_start: period.start,
        period_end: period.end,
        appointment_target: 3,
      }),
    );
    const before = await repo.findOneByOrFail({ id: old.id });

    const row = (await list()).items.find((i) => i.targetId === old.id);
    expect(row).toMatchObject({ eligible: false, appointments: { target: 3 } });
    await put(owner.token, nurse.staffId, 50).expect(422);
    expect(await repo.findOneByOrFail({ id: old.id })).toEqual(before);

    const own = await request(server())
      .get(`${API}/me?periodType=MONTHLY`)
      .set(...authHeader(nurse.token))
      .expect(200);
    expect((own.body.data ?? own.body).items[0].targetId).toBe(old.id);
  });

  it('nobody but the owner can list, set or delete, whatever their role', async () => {
    const [target] = await e2e.dataSource
      .getRepository(StaffTarget)
      .find({ where: { staff_id: doctor.staffId } });
    for (const m of [doctor, branchManager, ineligible.manager]) {
      await put(m.token, doctor.staffId, 1).expect(403);
      await request(server())
        .get(`${API}?periodType=MONTHLY`)
        .set(...authHeader(m.token))
        .expect(403);
      await request(server())
        .delete(`${API}/${target.id}`)
        .set(...authHeader(m.token))
        .expect(403);
    }
  });
});
