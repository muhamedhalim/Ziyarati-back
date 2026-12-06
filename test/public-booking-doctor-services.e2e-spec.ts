import request from 'supertest';
import { randomUUID } from 'node:crypto';

import {
  authHeader,
  createE2eApp,
  createOwnerFixture,
  type E2eApp,
  type OwnerFixture,
} from './utils/whatsapp-e2e-app';
import { doctorProfile } from './utils/medical-profile';
import { PublicDiscoveryService } from '../src/modules/public-discovery/public-discovery.service';

const API = '/api/v1';
const WEDNESDAY = 3;

/**
 * Doctor-specific services on the public booking surfaces, real Postgres: the services a doctor
 * is offered for are exactly those assigned through the clinic's own team-member configuration
 * (`POST /staff/from-new-user`, then `PUT /staff/:id/services` → `staff_services`). No fallback
 * to every branch service for a doctor with no assignments, and the doctor roster for a service
 * lists only doctors assigned it.
 */
describe('Public booking — doctor-specific services', () => {
  let e2e: E2eApp;
  let owner: OwnerFixture;
  let branchId: string;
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

  const service = (name: string) =>
    insert(
      `INSERT INTO services ("tenantId", "categoryId", public_slug, name, duration_minutes, base_price, is_active)
       VALUES ($1, NULL, $2, $3, 30, 100, true)`,
      [owner.tenantId, `svc-${randomUUID().slice(0, 8)}`, name],
    );

  /** The dashboard's "Add Team Member", then its service assignment. */
  const doctor = async (serviceIds: string[]) => {
    const res = await send('post', '/staff/from-new-user', {
      email: `ds-${randomUUID().slice(0, 8)}@example.test`,
      fullName: `Doctor ${randomUUID().slice(0, 6)}`,
      roleSlug: 'doctor',
      // The medical fields a doctor requires: title + the clinic's classification(s).
      ...(await doctorProfile(e2e.dataSource, owner.tenantId)),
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
    if (serviceIds.length) {
      const assigned = await send('put', `/staff/${id}/services`, {
        serviceIds,
      });
      expect(assigned.status).toBeLessThan(300);
    }
    return id;
  };

  beforeAll(async () => {
    e2e = await createE2eApp();
    owner = await createOwnerFixture(e2e, 'public-doctor-services');
    branchId = await insert(
      `INSERT INTO branches ("tenantId", name, timezone, is_active) VALUES ($1, 'Main', 'UTC', true)`,
      [owner.tenantId],
    );
    svc.cleaning = await service('Cleaning');
    svc.whitening = await service('Whitening');
    svc.unassigned = await service('Unassigned service');
    staff.a = await doctor([svc.cleaning]);
    staff.b = await doctor([svc.whitening]);
    staff.none = await doctor([]);
  }, 120_000);

  afterAll(async () => {
    await e2e?.app.close();
  }, 30_000);

  const ids = (rows: { id: string }[]) => rows.map((r) => r.id).sort();

  it('Doctor A only sees services assigned to Doctor A; Doctor B only Doctor B’s', async () => {
    const discovery = e2e.app.get(PublicDiscoveryService);
    expect(
      ids(
        await discovery.listBranchServices(owner.tenantId, branchId, {
          staffId: staff.a,
        }),
      ),
    ).toEqual([svc.cleaning]);
    expect(
      ids(
        await discovery.listBranchServices(owner.tenantId, branchId, {
          staffId: staff.b,
        }),
      ),
    ).toEqual([svc.whitening]);
  });

  it('a doctor with no assigned services gets an empty list, never every branch service', async () => {
    const discovery = e2e.app.get(PublicDiscoveryService);
    expect(
      await discovery.listBranchServices(owner.tenantId, branchId, {
        staffId: staff.none,
      }),
    ).toEqual([]);
    // The unscoped branch list is unchanged.
    expect(
      ids(await discovery.listBranchServices(owner.tenantId, branchId)),
    ).toEqual([svc.cleaning, svc.whitening, svc.unassigned].sort());
  });

  it('the public doctor roster for a service lists only doctors assigned it', async () => {
    const discovery = e2e.app.get(PublicDiscoveryService);
    expect(
      ids(
        await discovery.listBranchDoctors(owner.tenantId, branchId, {
          serviceIds: [svc.cleaning],
          assignedOnly: true,
        }),
      ),
    ).toEqual([staff.a]);
    expect(
      await discovery.listBranchDoctors(owner.tenantId, branchId, {
        serviceIds: [svc.unassigned],
        assignedOnly: true,
      }),
    ).toEqual([]);
  });

  it('another clinic’s doctor id never scopes this clinic’s services', async () => {
    const discovery = e2e.app.get(PublicDiscoveryService);
    expect(
      await discovery.listBranchServices(randomUUID(), branchId, {
        staffId: staff.a,
      }),
    ).toEqual([]);
  });
});
