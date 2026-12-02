/**
 * GET /staff after a staff member was removed, over real HTTP and real Postgres.
 *
 * `DELETE /staff/:id` soft-deletes the profile and the account but keeps the
 * account's `branch_users` and `user_roles` rows. Loading the `user` relation
 * of such a row yields `null` (TypeORM leaves soft-deleted rows out of the
 * join), which made every branch-filtered staff list answer 500. Only a real
 * database shows this: a mocked repository returns whatever user it is told to.
 */
import request from 'supertest';
import { randomUUID } from 'node:crypto';

import {
  createE2eApp,
  createOwnerFixture,
  grantSystemRole,
  authHeader,
  cleanupTenant,
  type E2eApp,
  type OwnerFixture,
} from './utils/whatsapp-e2e-app';

import { Branch } from '../src/entities/SaaS-Core/Branch';
import { BranchUser } from '../src/entities/Multi Branch/BranchUser';
import { Tenant } from '../src/entities/SaaS-Core/Tenant';
import { StaffProfile } from '../src/entities/Staff/StaffProfile';
import { PHYSICIAN_PROFILE } from './utils/medical-profile';
import { User } from '../src/entities/Auth&RBAC/User';

const API = '/api/v1';

describe('GET /staff with a removed staff member (e2e)', () => {
  let e2e: E2eApp;
  let owner: OwnerFixture;
  let branchId: string;
  let keptProfileId: string;

  beforeAll(async () => {
    e2e = await createE2eApp();
    owner = await createOwnerFixture(e2e, 'stafflist');
    const ds = e2e.dataSource;
    const tenant = { id: owner.tenantId } as Tenant;

    const branch = await ds
      .getRepository(Branch)
      .save({ tenant, name: 'Branch A', timezone: 'UTC' });
    branchId = branch.id;

    const makeDoctor = async (name: string) => {
      const user = await ds.getRepository(User).save({
        tenant,
        email: `doc-${randomUUID().slice(0, 8)}@example.test`,
        full_name: name,
        is_active: true,
      });
      await grantSystemRole(e2e, user.id, 'doctor');
      await ds.getRepository(BranchUser).save({
        tenant,
        branch: { id: branchId } as Branch,
        user: { id: user.id } as User,
        is_primary: true,
      });
      const profile = await ds.getRepository(StaffProfile).save({
        public_slug: `stf-${randomUUID().slice(0, 8)}`,
        tenant,
        user: { id: user.id } as User,
        is_available_for_booking: true,
        ...PHYSICIAN_PROFILE,
      });
      return profile.id;
    };

    keptProfileId = await makeDoctor('Kept Doctor');
    const removedProfileId = await makeDoctor('Removed Doctor');

    await request(e2e.app.getHttpServer())
      .delete(`${API}/staff/${removedProfileId}`)
      .set(...authHeader(owner.token))
      .expect(204);
  }, 60_000);

  afterAll(async () => {
    if (owner) await cleanupTenant(e2e, owner.tenantId);
    await e2e?.app.close();
  });

  it.each([
    ['branch and role', () => ({ branchId, role: 'doctor', limit: 100 })],
    ['branch only', () => ({ branchId, limit: 100 })],
    ['role only', () => ({ role: 'doctor', limit: 100 })],
    ['bookable in a branch', () => ({ branchId, bookable: 'true' })],
  ])('lists only the remaining staff member: %s', async (_label, query) => {
    const res = await request(e2e.app.getHttpServer())
      .get(`${API}/staff`)
      .query(query())
      .set(...authHeader(owner.token))
      .expect(200);

    const body = res.body as { data: { id: string }[]; total: number };
    expect(body.data.map((s) => s.id)).toEqual([keptProfileId]);
    expect(body.total).toBe(1);
  });
});
