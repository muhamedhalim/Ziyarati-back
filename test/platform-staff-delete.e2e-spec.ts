/**
 * HTTP e2e — Super Admin edit + delete of platform staff.
 *
 * Real AppModule against the migrations-built `ziyarati_e2e` database, so the
 * guards, the soft delete and the partial unique email index are the ones
 * production has. Every fixture is created here and removed in `afterAll`.
 */
import request from 'supertest';
import { randomUUID } from 'node:crypto';
import type { QueryRunner } from 'typeorm';

import {
  authHeader,
  createE2eApp,
  createOwnerFixture,
  cleanupTenant,
  type E2eApp,
  type OwnerFixture,
} from './utils/whatsapp-e2e-app';
import {
  cookieHeader,
  loginAndGetJar,
  snapshotTokens,
  liveTokens,
} from './utils/auth-concurrency-fixtures';
import { AuthService } from '../src/modules/auth/auth.service';

import { Role } from '../src/entities/Auth&RBAC/Role';
import { User } from '../src/entities/Auth&RBAC/User';
import { UserRole } from '../src/entities/Auth&RBAC/UserRole';
import { ROLE } from '../src/rbac/rbac.constants';

const API = '/api/v1';
const RUN = randomUUID().slice(0, 8);

interface Actor {
  userId: string;
  token: string;
}

describe('Platform staff — edit and delete (HTTP e2e)', () => {
  let e2e: E2eApp;
  let owner: OwnerFixture;
  let admin: Actor;
  let support: Actor;
  let salesSelf: Actor;
  const createdUserIds: string[] = [];
  const createdTenantIds: string[] = [];

  const http = () => e2e.app.getHttpServer();
  const get = (path: string, token = admin.token) =>
    request(http())
      .get(`${API}${path}`)
      .set(...authHeader(token));
  const post = (path: string, body: object = {}, token = admin.token) =>
    request(http())
      .post(`${API}${path}`)
      .set(...authHeader(token))
      .send(body);
  const patch = (path: string, body: object = {}, token = admin.token) =>
    request(http())
      .patch(`${API}${path}`)
      .set(...authHeader(token))
      .send(body);
  const del = (path: string, token = admin.token) =>
    request(http())
      .delete(`${API}${path}`)
      .set(...authHeader(token));

  const mint = (userId: string, tenantId: string | null) =>
    e2e.jwt.signAsync(
      { sub: userId, tenantId, type: 'access' },
      {
        secret: e2e.config.get<string>(
          'JWT_ACCESS_SECRET',
          'dev-access-secret',
        ),
        expiresIn: '15m',
      },
    );

  async function createPlatformActor(
    roleSlug: string,
    label: string,
  ): Promise<Actor> {
    const role = await e2e.dataSource
      .getRepository(Role)
      .createQueryBuilder('r')
      .where('r.slug = :slug', { slug: roleSlug })
      .andWhere('r."tenantId" IS NULL')
      .getOne();
    if (!role) throw new Error(`Role "${roleSlug}" is not seeded.`);
    const users = e2e.dataSource.getRepository(User);
    const user = await users.save(
      users.create({
        tenant: undefined,
        email: `${label}-${RUN}-${randomUUID().slice(0, 6)}@example.test`,
        full_name: `E2E ${label}`,
        is_active: true,
      }),
    );
    await e2e.dataSource
      .getRepository(UserRole)
      .save({ user: { id: user.id } as User, role: { id: role.id } as Role });
    createdUserIds.push(user.id);
    return { userId: user.id, token: await mint(user.id, null) };
  }

  const emailOf = (label: string) => `del-${label}-${RUN}@example.test`;

  async function createStaff(
    label: string,
    roleSlug: string = ROLE.PLATFORM_SALES,
  ): Promise<string> {
    const res = await post('/platform/staff', {
      email: emailOf(label),
      fullName: `Staff ${label}`,
      roleSlug,
      sendInvitation: false,
    }).expect(201);
    createdUserIds.push(res.body.id);
    return res.body.id as string;
  }

  async function seedClinic(label: string): Promise<string> {
    const [row] = (await e2e.dataSource.query(
      `INSERT INTO tenants (name, slug, contact_email, approval_status)
       VALUES ($1, $2, $3, 'APPROVED') RETURNING id`,
      [
        `StaffDel ${label}`,
        `sd-${RUN}-${label}`,
        `sd-${RUN}-${label}@example.test`,
      ],
    )) as Array<{ id: string }>;
    createdTenantIds.push(row.id);
    return row.id;
  }

  const userRow = async (id: string) =>
    (
      (await e2e.dataSource.query(
        `SELECT full_name, phone, is_active, deleted_at, "tenantId" AS tenant FROM users WHERE id = $1`,
        [id],
      )) as Array<{
        full_name: string;
        phone: string | null;
        is_active: boolean;
        deleted_at: Date | null;
        tenant: string | null;
      }>
    )[0];

  const idsOf = (res: { body: { data: Array<{ id: string }> } }) =>
    res.body.data.map((s) => s.id);

  beforeAll(async () => {
    e2e = await createE2eApp();
    owner = await createOwnerFixture(e2e, 'staffdel-owner');
    admin = await createPlatformActor(ROLE.SUPER_ADMIN, 'sa');
    support = await createPlatformActor(ROLE.PLATFORM_SUPPORT, 'cs');
    salesSelf = await createPlatformActor(ROLE.PLATFORM_SALES, 'self');
  }, 90_000);

  afterAll(async () => {
    const ds = e2e.dataSource;
    await ds.query(
      `DELETE FROM sales_bonus_records WHERE sales_user_id = ANY($1::uuid[])`,
      [createdUserIds],
    );
    await ds.query(
      `DELETE FROM sales_target_revisions WHERE target_id IN
         (SELECT id FROM sales_targets WHERE sales_user_id = ANY($1::uuid[]))`,
      [createdUserIds],
    );
    await ds.query(
      `DELETE FROM sales_targets WHERE sales_user_id = ANY($1::uuid[])`,
      [createdUserIds],
    );
    await ds.query(
      `DELETE FROM sales_clinic_assignments WHERE sales_user_id = ANY($1::uuid[])`,
      [createdUserIds],
    );
    await ds.query(`DELETE FROM api_logs WHERE "tenantId" = ANY($1::uuid[])`, [
      createdTenantIds,
    ]);
    await ds.query(
      `DELETE FROM audit_logs WHERE "tenantId" = ANY($1::uuid[])`,
      [createdTenantIds],
    );
    await ds.query(`DELETE FROM tenants WHERE id = ANY($1::uuid[])`, [
      createdTenantIds,
    ]);
    await ds.query(
      `DELETE FROM password_resets WHERE "userId" = ANY($1::uuid[])`,
      [createdUserIds],
    );
    await ds.query(
      `DELETE FROM refresh_tokens WHERE "userId" = ANY($1::uuid[])`,
      [createdUserIds],
    );
    await ds.query(`DELETE FROM user_roles WHERE "userId" = ANY($1::uuid[])`, [
      createdUserIds,
    ]);
    await ds.query(`DELETE FROM audit_logs WHERE "userId" = ANY($1::uuid[])`, [
      createdUserIds,
    ]);
    await ds.query(`DELETE FROM users WHERE id = ANY($1::uuid[])`, [
      createdUserIds,
    ]);
    await cleanupTenant(e2e, owner.tenantId);
    await e2e.app.close();
  }, 60_000);

  describe('access control', () => {
    let targetId: string;
    beforeAll(async () => {
      targetId = await createStaff('guarded');
    });

    it('refuses an anonymous caller', async () => {
      await request(http())
        .delete(`${API}/platform/staff/${targetId}`)
        .expect(401);
      await request(http())
        .patch(`${API}/platform/staff/${targetId}`)
        .send({ fullName: 'x' })
        .expect(401);
    });

    it.each([
      ['a clinic owner', () => owner.token],
      ['platform support', () => support.token],
      ['a sales employee', () => salesSelf.token],
    ])(
      'refuses %s on edit and delete, changing nothing',
      async (_label, token) => {
        await patch(
          `/platform/staff/${targetId}`,
          { fullName: 'Hijacked' },
          token(),
        ).expect(403);
        await del(`/platform/staff/${targetId}`, token()).expect(403);
        const row = await userRow(targetId);
        expect(row).toMatchObject({
          full_name: 'Staff guarded',
          deleted_at: null,
          is_active: true,
        });
      },
    );

    it('cannot delete itself or another super admin', async () => {
      await del(`/platform/staff/${admin.userId}`).expect(403);
      const other = await createPlatformActor(ROLE.SUPER_ADMIN, 'sa2');
      await del(`/platform/staff/${other.userId}`).expect(403);
      expect((await userRow(other.userId)).deleted_at).toBeNull();
    });

    it('a clinic user is a 404 and stays untouched (tenant isolation)', async () => {
      const before = await userRow(owner.userId);
      await del(`/platform/staff/${owner.userId}`).expect(404);
      await patch(`/platform/staff/${owner.userId}`, { fullName: 'x' }).expect(
        404,
      );
      expect(await userRow(owner.userId)).toEqual(before);
    });

    it('rejects a non-uuid and 404s an unknown id', async () => {
      await del('/platform/staff/not-a-uuid').expect(400);
      await del(`/platform/staff/${randomUUID()}`).expect(404);
    });
  });

  describe('edit', () => {
    it('updates name and phone, shows in the sales list, and refuses email / role fields', async () => {
      const id = await createStaff('edit');
      await patch(`/platform/staff/${id}`, {
        fullName: 'Renamed Rep',
        phone: '+966509876543',
      }).expect(200);
      expect(await userRow(id)).toMatchObject({
        full_name: 'Renamed Rep',
        phone: '+966509876543',
      });

      const list = await get(
        '/platform/sales/employees?search=Renamed%20Rep',
      ).expect(200);
      expect(idsOf(list)).toContain(id);

      await patch(`/platform/staff/${id}`, {
        email: 'other@example.test',
      }).expect(400);
      await patch(`/platform/staff/${id}`, {
        roleSlugs: [ROLE.SUPER_ADMIN],
      }).expect(400);
    });
  });

  describe('delete', () => {
    it('soft-deletes: gone from every list, history kept, sessions and links dead, email reusable', async () => {
      const id = await createStaff('gone');
      const tenantId = await seedClinic('history');
      // An ENDED assignment is history and must not block the delete.
      await post(`/platform/sales/employees/${id}/assignments`, {
        tenantIds: [tenantId],
        kind: 'managed',
      }).expect(201);
      await e2e.dataSource.query(
        `UPDATE sales_clinic_assignments SET ended_at = now(), end_reason = 'unassigned'
          WHERE sales_user_id = $1`,
        [id],
      );
      const token = await mint(id, null);
      await get('/platform/sales/me', token).expect(200);
      await e2e.dataSource.query(
        `INSERT INTO password_resets ("userId", token_hash, expires_at)
         VALUES ($1, $2, now() + interval '1 day')`,
        [id, `hash-${RUN}`],
      );

      const res = await del(`/platform/staff/${id}`).expect(200);
      expect(res.body).toEqual({ id, deleted: true });

      const row = await userRow(id);
      expect(row.deleted_at).not.toBeNull();
      expect(row.is_active).toBe(false);

      expect(
        idsOf(await get('/platform/staff?limit=100').expect(200)),
      ).not.toContain(id);
      expect(
        idsOf(await get('/platform/sales/employees?limit=100').expect(200)),
      ).not.toContain(id);
      await get(`/platform/sales/employees/${id}`).expect(404);

      // The signed-in session stops working immediately.
      await get('/platform/sales/me', token).expect(401);

      const open = await e2e.dataSource.query(
        `SELECT 1 FROM password_resets WHERE "userId" = $1 AND used_at IS NULL`,
        [id],
      );
      expect(open).toHaveLength(0);

      // History still resolves the person's name.
      const history = await get(
        `/platform/sales/clinics/${tenantId}/assignments`,
      ).expect(200);
      expect(history.body.data[0].employee).toMatchObject({
        id,
        name: 'Staff gone',
      });

      const [audit] = (await e2e.dataSource.query(
        `SELECT "userId" AS actor, old_values FROM audit_logs
          WHERE action = 'platform_admin.staff.delete' AND entity_id = $1`,
        [id],
      )) as Array<{ actor: string; old_values: Record<string, unknown> }>;
      expect(audit.actor).toBe(admin.userId);
      expect(audit.old_values).toMatchObject({
        email: emailOf('gone'),
        isActive: true,
      });

      // A second delete, an edit and a status change all see nothing.
      await del(`/platform/staff/${id}`).expect(404);
      await patch(`/platform/staff/${id}`, { fullName: 'x' }).expect(404);
      await patch(`/platform/staff/${id}/status`, { isActive: true }).expect(
        404,
      );

      const again = await createStaff('gone');
      expect(again).not.toBe(id);
    });

    it('also deletes a platform support account', async () => {
      const id = await createStaff('support', ROLE.PLATFORM_SUPPORT);
      await del(`/platform/staff/${id}`).expect(200);
      expect((await userRow(id)).deleted_at).not.toBeNull();
    });

    it('409 while the employee still owns clinics; nothing changes', async () => {
      const id = await createStaff('owns');
      const tenantId = await seedClinic('owned');
      await post(`/platform/sales/employees/${id}/assignments`, {
        tenantIds: [tenantId],
        kind: 'managed',
      }).expect(201);

      const res = await del(`/platform/staff/${id}`).expect(409);
      expect(res.body.context).toMatchObject({ activeAssignments: 1 });
      expect(await userRow(id)).toMatchObject({
        deleted_at: null,
        is_active: true,
      });
    });

    it('409 while an approved bonus is unpaid; allowed once paid, and past totals keep the target', async () => {
      const id = await createStaff('bonus');
      const period = '2020-01';
      const overview = async () =>
        (await get(`/platform/sales/overview?period=${period}`).expect(200))
          .body.targetsSet as number;

      const [target] = (await e2e.dataSource.query(
        `INSERT INTO sales_targets (sales_user_id, period_month, metric, target_value)
         VALUES ($1, '2020-01-01', 'new_clinics', 5) RETURNING id`,
        [id],
      )) as Array<{ id: string }>;
      await e2e.dataSource.query(
        `INSERT INTO sales_bonus_records
           (sales_user_id, target_id, period_month, metric, target_value, achieved_value,
            achievement_pct, rule_snapshot, bonus_amount, currency, status, computed_at,
            approved_by, approved_at)
         VALUES ($1, $2, '2020-01-01', 'new_clinics', 5, 5, 100, '{}'::jsonb, 100, 'SAR',
                 'approved', now(), $3, now())`,
        [id, target.id, admin.userId],
      );
      const before = await overview();

      const res = await del(`/platform/staff/${id}`).expect(409);
      expect(res.body.context).toMatchObject({ unpaidBonuses: 1 });

      await e2e.dataSource.query(
        `UPDATE sales_bonus_records SET status = 'paid', paid_marked_by = $2, paid_marked_at = now()
          WHERE sales_user_id = $1`,
        [id, admin.userId],
      );
      await del(`/platform/staff/${id}`).expect(200);

      // The closed month is history: deleting the account does not rewrite it.
      expect(await overview()).toBe(before);
      const kept = await e2e.dataSource.query(
        `SELECT 1 FROM sales_bonus_records WHERE sales_user_id = $1`,
        [id],
      );
      expect(kept).toHaveLength(1);
    });
  });

  describe('sessions of a signed-in employee', () => {
    const PASSWORD = 'Del3te!Me-Now';

    it('real cookies, refresh and a new login all stop working once deleted', async () => {
      const id = await createStaff('session', ROLE.PLATFORM_SUPPORT);
      // The invitation path: a one-time token sets the first password.
      const setup = await e2e.app.get(AuthService).issuePasswordSetupToken(id);
      await request(http())
        .post(`${API}/auth/reset-password`)
        .send({ token: setup, newPassword: PASSWORD })
        .expect(200);

      // Two devices.
      const first = await loginAndGetJar(e2e, emailOf('session'), PASSWORD);
      const second = await loginAndGetJar(e2e, emailOf('session'), PASSWORD);
      const me = (jar: typeof first) =>
        request(http())
          .get(`${API}/auth/me`)
          .set({ Cookie: cookieHeader(jar) });
      const refresh = (jar: typeof first) =>
        request(http())
          .post(`${API}/auth/refresh`)
          .set({
            Cookie: cookieHeader(jar),
            'X-CSRF-Token': jar.csrf_token ?? '',
          });
      await me(first).expect(200);
      await me(second).expect(200);
      expect(liveTokens(await snapshotTokens(e2e, id))).toHaveLength(2);

      await del(`/platform/staff/${id}`).expect(200);

      for (const jar of [first, second]) {
        await me(jar).expect(401);
        await refresh(jar).expect(401);
      }
      expect(liveTokens(await snapshotTokens(e2e, id))).toHaveLength(0);
      await request(http())
        .post(`${API}/auth/login`)
        .send({ email: emailOf('session'), password: PASSWORD })
        .expect(401);
    });

    it("keeps a support agent's ticket history readable under their name", async () => {
      const id = await createStaff('agent', ROLE.PLATFORM_SUPPORT);
      const token = await mint(id, null);
      const ticket = await post(
        '/support-tickets',
        {
          subject: `Staff delete history ${RUN}`,
          category: 'technical',
          priority: 'medium',
          description: 'History must survive the agent.',
        },
        owner.token,
      ).expect(201);
      await post(
        `/platform/support-tickets/${ticket.body.id}/replies`,
        { note: 'Looking into it now.' },
        token,
      ).expect(201);

      await del(`/platform/staff/${id}`).expect(200);

      await post(
        `/platform/support-tickets/${ticket.body.id}/replies`,
        { note: 'Still here?' },
        token,
      ).expect(401);
      const view = await get(
        `/platform/support-tickets/${ticket.body.id}`,
      ).expect(200);
      const reply = (
        view.body.history as Array<{ type: string; note?: string }>
      ).find((e) => e.note === 'Looking into it now.');
      expect(JSON.stringify(reply)).toContain('Staff agent');
      const [row] = (await e2e.dataSource.query(
        `SELECT "actorId" AS actor, actor_name FROM support_ticket_events
          WHERE "ticketId" = $1 AND note = 'Looking into it now.'`,
        [ticket.body.id],
      )) as Array<{ actor: string; actor_name: string }>;
      expect(row).toEqual({ actor: id, actor_name: 'Staff agent' });
    });
  });

  // Each case holds the other writer's locks open on a second connection, so the
  // interleaving is forced rather than left to timing.
  describe('delete racing a clinic assignment', () => {
    const pause = () => new Promise((r) => setTimeout(r, 700));

    async function inOpenTx(
      work: (tx: QueryRunner) => Promise<void>,
      request: () => PromiseLike<{ status: number }>,
    ): Promise<number> {
      const tx = e2e.dataSource.createQueryRunner();
      await tx.connect();
      await tx.startTransaction();
      try {
        await work(tx);
        const pending = Promise.resolve(request().then((r) => r.status));
        await pause();
        await tx.commitTransaction();
        return await pending;
      } finally {
        if (tx.isTransactionActive) await tx.rollbackTransaction();
        await tx.release();
      }
    }

    it('delete waits for an in-flight assignment, then refuses', async () => {
      const id = await createStaff('race-a');
      const tenantId = await seedClinic('race-a');
      const status = await inOpenTx(
        async (tx) => {
          await tx.query(
            `INSERT INTO sales_clinic_assignments (sales_user_id, tenant_id, kind, assigned_by)
             VALUES ($1, $2, 'managed', $3)`,
            [id, tenantId, admin.userId],
          );
        },
        () => del(`/platform/staff/${id}`),
      );
      expect(status).toBe(409);
      expect((await userRow(id)).deleted_at).toBeNull();
    });

    it('an assignment waits for an in-flight delete, then finds no employee', async () => {
      const id = await createStaff('race-b');
      const tenantId = await seedClinic('race-b');
      const status = await inOpenTx(
        async (tx) => {
          await tx.query(`SELECT 1 FROM users WHERE id = $1 FOR UPDATE`, [id]);
          await tx.query(`UPDATE users SET deleted_at = now() WHERE id = $1`, [
            id,
          ]);
        },
        () =>
          post(`/platform/sales/employees/${id}/assignments`, {
            tenantIds: [tenantId],
            kind: 'managed',
          }),
      );
      expect(status).toBe(404);
      const rows = await e2e.dataSource.query(
        `SELECT 1 FROM sales_clinic_assignments WHERE sales_user_id = $1`,
        [id],
      );
      expect(rows).toHaveLength(0);
    });
  });
});
