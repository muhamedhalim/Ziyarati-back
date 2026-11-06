/**
 * HTTP e2e for the Super Admin user directory + login-email correction
 * (`/platform/users`). Boots the REAL AppModule against the migrations-built
 * `ziyarati_e2e` database (jest-e2e.env.js), so the guard chain, the global
 * ValidationPipe, the partial unique index `uq_user_email_global` and the
 * real login flow all run exactly as in production.
 *
 * Covers: who can list (super admin only — owner / manager / platform
 * support refused), editing an email persists in the DB with the SAME id and
 * relations, conflict / invalid / unknown-user / mass-assignment refusals,
 * a concurrent race for one address, login with the new address (old one
 * refused), live sessions revoked, reset links burned, and the audit row.
 *
 * DATABASE ISOLATION: every fixture is a fresh tenant or a dedicated
 * platform user; afterAll removes all of them.
 */
import request from 'supertest';
import * as bcrypt from 'bcrypt';
import { randomUUID } from 'node:crypto';

import {
  authHeader,
  cleanupTenant,
  createE2eApp,
  createOwnerFixture,
  grantSystemRole,
  type E2eApp,
  type OwnerFixture,
} from './utils/whatsapp-e2e-app';

import { User } from '../src/entities/Auth&RBAC/User';
import { ROLE } from '../src/rbac/rbac.constants';

const API = '/api/v1';
const PASSWORD = 'E2e-Str0ng!Pass';

async function mintToken(e2e: E2eApp, userId: string, tenantId: string | null) {
  return e2e.jwt.signAsync(
    { sub: userId, tenantId, type: 'access' },
    {
      secret: e2e.config.get<string>('JWT_ACCESS_SECRET', 'dev-access-secret'),
      expiresIn: '15m',
    },
  );
}

async function createPlatformUser(
  e2e: E2eApp,
  roleSlug: string,
  label: string,
) {
  const users = e2e.dataSource.getRepository(User);
  const suffix = `${label}-${randomUUID().slice(0, 8)}`;
  const user = await users.save(
    users.create({
      email: `${suffix}@example.test`,
      full_name: `E2E ${suffix}`,
      is_active: true,
    }),
  );
  await grantSystemRole(e2e, user.id, roleSlug);
  return { userId: user.id, token: await mintToken(e2e, user.id, null) };
}

describe('Platform users directory + email change (HTTP e2e)', () => {
  let e2e: E2eApp;
  let server: ReturnType<E2eApp['app']['getHttpServer']>;
  let clinic: OwnerFixture;
  let otherClinic: OwnerFixture;
  let superAdmin: { userId: string; token: string };
  let support: { userId: string; token: string };
  let manager: { userId: string; token: string };
  const platformUserIds: string[] = [];

  beforeAll(async () => {
    e2e = await createE2eApp();
    server = e2e.app.getHttpServer();
    clinic = await createOwnerFixture(e2e, 'pu-owner');
    otherClinic = await createOwnerFixture(e2e, 'pu-other');
    superAdmin = await createPlatformUser(e2e, ROLE.SUPER_ADMIN, 'pu-sa');
    support = await createPlatformUser(e2e, ROLE.PLATFORM_SUPPORT, 'pu-cs');
    platformUserIds.push(superAdmin.userId, support.userId);

    // A clinic manager in `clinic`, with a real password so login can be tested.
    const users = e2e.dataSource.getRepository(User);
    const m = await users.save(
      users.create({
        tenant: { id: clinic.tenantId } as User['tenant'],
        email: `pu-manager-${randomUUID().slice(0, 8)}@example.test`,
        full_name: 'E2E Manager',
        password_hash: await bcrypt.hash(PASSWORD, 4),
        is_active: true,
      }),
    );
    await grantSystemRole(e2e, m.id, ROLE.MANAGER);
    manager = {
      userId: m.id,
      token: await mintToken(e2e, m.id, clinic.tenantId),
    };
  }, 90_000);

  afterAll(async () => {
    if (!e2e) return;
    const ds = e2e.dataSource;
    // Audit rows written by the super admin about these tenants' users.
    await ds.query(`DELETE FROM audit_logs WHERE "userId" = ANY($1::uuid[])`, [
      platformUserIds,
    ]);
    for (const t of [clinic, otherClinic])
      if (t) await cleanupTenant(e2e, t.tenantId);
    await ds.query(
      `DELETE FROM password_resets WHERE "userId" = ANY($1::uuid[])`,
      [platformUserIds],
    );
    await ds.query(
      `DELETE FROM refresh_tokens WHERE "userId" = ANY($1::uuid[])`,
      [platformUserIds],
    );
    await ds.query(`DELETE FROM user_roles WHERE "userId" = ANY($1::uuid[])`, [
      platformUserIds,
    ]);
    await ds
      .query(`DELETE FROM api_logs WHERE "userId" = ANY($1::uuid[])`, [
        platformUserIds,
      ])
      .catch(() => undefined);
    await ds.query(`DELETE FROM users WHERE id = ANY($1::uuid[])`, [
      platformUserIds,
    ]);
    await e2e.app.close();
  });

  const emailOf = async (id: string): Promise<string | null> =>
    (
      await e2e.dataSource.query(`SELECT email FROM users WHERE id = $1`, [id])
    )[0]?.email ?? null;

  // ───────────────────────────── 1-3 Authorization ─────────────────────── //

  it('super admin lists users across every clinic with role, tenant and total', async () => {
    const res = await request(server)
      .get(`${API}/platform/users`)
      .query({ search: 'pu-', limit: 100 })
      .set(...authHeader(superAdmin.token))
      .expect(200);

    expect(res.body.total).toBeGreaterThanOrEqual(5);
    const byId = new Map<string, any>(res.body.data.map((u: any) => [u.id, u]));
    const owner = byId.get(clinic.userId);
    expect(owner).toMatchObject({
      email: clinic.email,
      roles: [ROLE.OWNER],
      tenant: { id: clinic.tenantId },
      isActive: true,
    });
    expect(owner.createdAt).toBeTruthy();
    expect(byId.get(otherClinic.userId)?.tenant?.id).toBe(otherClinic.tenantId);
    expect(byId.get(support.userId)?.tenant).toBeNull();
    // Nothing sensitive is ever serialized.
    expect(JSON.stringify(res.body)).not.toMatch(/password|hash|token/i);
  });

  it('filters by role and paginates', async () => {
    const res = await request(server)
      .get(`${API}/platform/users`)
      .query({ role: ROLE.MANAGER, search: 'pu-manager' })
      .set(...authHeader(superAdmin.token))
      .expect(200);
    expect(res.body.data.map((u: any) => u.id)).toEqual([manager.userId]);

    const page = await request(server)
      .get(`${API}/platform/users`)
      .query({ search: 'pu-', limit: 2, page: 1 })
      .set(...authHeader(superAdmin.token))
      .expect(200);
    expect(page.body.data).toHaveLength(2);
    expect(page.body.limit).toBe(2);
  });

  it.each([
    ['clinic owner', () => clinic.token],
    ['clinic manager', () => manager.token],
    ['platform support', () => support.token],
  ])('%s cannot list or edit (403)', async (_label, token) => {
    await request(server)
      .get(`${API}/platform/users`)
      .set(...authHeader(token()))
      .expect(403);
    await request(server)
      .get(`${API}/platform/users/roles`)
      .set(...authHeader(token()))
      .expect(403);
    await request(server)
      .patch(`${API}/platform/users/${otherClinic.userId}/email`)
      .set(...authHeader(token()))
      .send({ email: `hijack-${randomUUID().slice(0, 6)}@example.test` })
      .expect(403);
    expect(await emailOf(otherClinic.userId)).toBe(otherClinic.email);
  });

  it('anonymous request is refused (401)', async () => {
    await request(server).get(`${API}/platform/users`).expect(401);
  });

  // ───────────────────────── 4-5, 10 Happy path + login ────────────────── //

  it('changes the email in the DB, keeps id + relations, revokes sessions, and login moves to the new address', async () => {
    const oldEmail = (await emailOf(manager.userId))!;

    // A real session (cookies) and a pending reset link, both on the OLD address.
    const login = await request(server)
      .post(`${API}/auth/login`)
      .send({ email: oldEmail, password: PASSWORD })
      .expect(200);
    const cookies = login.get('Set-Cookie') ?? [];
    await request(server)
      .get(`${API}/auth/me`)
      .set('Cookie', cookies)
      .expect(200);
    await e2e.dataSource.query(
      `INSERT INTO password_resets (id, token_hash, expires_at, "userId")
       VALUES ($1, $2, now() + interval '1 hour', $3)`,
      [randomUUID(), `e2e-${randomUUID()}`, manager.userId],
    );

    const before = await e2e.dataSource.query(
      `SELECT u.id, u."tenantId", u.created_at, array_agg(ur."roleId" ORDER BY ur."roleId") AS roles
         FROM users u JOIN user_roles ur ON ur."userId" = u.id WHERE u.id = $1 GROUP BY u.id`,
      [manager.userId],
    );

    const newEmail = `pu-manager-fixed-${randomUUID().slice(0, 8)}@example.test`;
    const res = await request(server)
      .patch(`${API}/platform/users/${manager.userId}/email`)
      .set(...authHeader(superAdmin.token))
      .send({ email: `  ${newEmail.toUpperCase()} ` }) // normalized server-side
      .expect(200);
    expect(res.body).toMatchObject({
      id: manager.userId,
      email: newEmail,
      tenant: { id: clinic.tenantId },
    });

    // DB: physically updated, same row, same tenant + roles, one user only.
    const after = await e2e.dataSource.query(
      `SELECT u.id, u."tenantId", u.created_at, array_agg(ur."roleId" ORDER BY ur."roleId") AS roles
         FROM users u JOIN user_roles ur ON ur."userId" = u.id WHERE u.id = $1 GROUP BY u.id`,
      [manager.userId],
    );
    expect(after).toEqual(before);
    expect(await emailOf(manager.userId)).toBe(newEmail);
    const dup = await e2e.dataSource.query(
      `SELECT count(*)::int AS n FROM users WHERE email = $1`,
      [oldEmail],
    );
    expect(dup[0].n).toBe(0);

    // Pending reset link burned; live session revoked.
    const live = await e2e.dataSource.query(
      `SELECT count(*)::int AS n FROM password_resets WHERE "userId" = $1 AND used_at IS NULL`,
      [manager.userId],
    );
    expect(live[0].n).toBe(0);
    await request(server)
      .get(`${API}/auth/me`)
      .set('Cookie', cookies)
      .expect(401);

    // Login: old address refused, new address works and resolves to the same id.
    await request(server)
      .post(`${API}/auth/login`)
      .send({ email: oldEmail, password: PASSWORD })
      .expect(401);
    const relogin = await request(server)
      .post(`${API}/auth/login`)
      .send({ email: newEmail, password: PASSWORD })
      .expect(200);
    expect(relogin.body.user).toMatchObject({
      id: manager.userId,
      email: newEmail,
    });

    // 12 — audit row: actor, target, tenant, old → new, timestamp; no secrets.
    const audit = await e2e.dataSource.query(
      `SELECT "userId", "tenantId", entity_type, entity_id, old_values, new_values, created_at
         FROM audit_logs WHERE action = 'platform_admin.user.email_changed' AND entity_id = $1`,
      [manager.userId],
    );
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({
      userId: superAdmin.userId,
      tenantId: clinic.tenantId,
      entity_type: 'User',
      old_values: { email: oldEmail },
      new_values: { email: newEmail },
    });
    expect(audit[0].created_at).toBeTruthy();
    expect(JSON.stringify(audit[0])).not.toMatch(/password|hash|token/i);
  });

  // ─────────────────────────── 6-8 Refusals ────────────────────────────── //

  it('refuses an email already used by another user — any case (409)', async () => {
    const res = await request(server)
      .patch(`${API}/platform/users/${otherClinic.userId}/email`)
      .set(...authHeader(superAdmin.token))
      .send({ email: clinic.email.toUpperCase() })
      .expect(409);
    expect(res.body.error?.code ?? res.body.code).toBe('EMAIL_ALREADY_EXISTS');
    expect(await emailOf(otherClinic.userId)).toBe(otherClinic.email);
  });

  it.each(['not-an-email', 'a@b', '', 'x'.repeat(250) + '@example.test'])(
    'refuses invalid email %p (400)',
    async (email) => {
      await request(server)
        .patch(`${API}/platform/users/${otherClinic.userId}/email`)
        .set(...authHeader(superAdmin.token))
        .send({ email })
        .expect(400);
      expect(await emailOf(otherClinic.userId)).toBe(otherClinic.email);
    },
  );

  it('refuses mass assignment of any other field (400)', async () => {
    await request(server)
      .patch(`${API}/platform/users/${otherClinic.userId}/email`)
      .set(...authHeader(superAdmin.token))
      .send({
        email: `ma-${randomUUID().slice(0, 6)}@example.test`,
        is_active: false,
        tenantId: clinic.tenantId,
      })
      .expect(400);
    expect(await emailOf(otherClinic.userId)).toBe(otherClinic.email);
  });

  it('refuses the same email (422 SAME_EMAIL)', async () => {
    const res = await request(server)
      .patch(`${API}/platform/users/${otherClinic.userId}/email`)
      .set(...authHeader(superAdmin.token))
      .send({ email: otherClinic.email })
      .expect(422);
    expect(JSON.stringify(res.body)).toContain('SAME_EMAIL');
  });

  it('404 for a non-existent user, 400 for a malformed id', async () => {
    await request(server)
      .patch(`${API}/platform/users/${randomUUID()}/email`)
      .set(...authHeader(superAdmin.token))
      .send({ email: `ghost-${randomUUID().slice(0, 6)}@example.test` })
      .expect(404);
    await request(server)
      .patch(`${API}/platform/users/not-a-uuid/email`)
      .set(...authHeader(superAdmin.token))
      .send({ email: `ghost-${randomUUID().slice(0, 6)}@example.test` })
      .expect(400);
  });

  // ────────────────────────────── 9 Concurrency ────────────────────────── //

  it('two users racing for the same address: exactly one wins, the other gets 409', async () => {
    const contested = `pu-race-${randomUUID().slice(0, 8)}@example.test`;
    const targets = [clinic.userId, otherClinic.userId];
    const results = await Promise.all(
      targets.map((id) =>
        request(server)
          .patch(`${API}/platform/users/${id}/email`)
          .set(...authHeader(superAdmin.token))
          .send({ email: contested }),
      ),
    );
    expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
    const holders = await e2e.dataSource.query(
      `SELECT id FROM users WHERE email = $1`,
      [contested],
    );
    expect(holders).toHaveLength(1);
    const winner = results.findIndex((r) => r.status === 200);
    expect(holders[0].id).toBe(targets[winner]);
  });

  // ───────────────────────── Special accounts ──────────────────────────── //

  it('per-clinic AI-bot actors are hidden from the list and 404 on edit (they are found BY EMAIL)', async () => {
    const ds = e2e.dataSource;
    const roleId = randomUUID();
    const botId = randomUUID();
    const botEmail = `pu-bot-${randomUUID().slice(0, 8)}@example.test`;
    await ds.query(
      `INSERT INTO roles (id, name, slug, is_system, "tenantId") VALUES ($1, 'AI Assistant', $2, false, $3)`,
      [roleId, ROLE.AI_BOT, clinic.tenantId],
    );
    await ds.query(
      `INSERT INTO users (id, email, full_name, is_active, "tenantId") VALUES ($1, $2, 'AI Assistant', true, $3)`,
      [botId, botEmail, clinic.tenantId],
    );
    await ds.query(
      `INSERT INTO user_roles (id, "userId", "roleId") VALUES ($1, $2, $3)`,
      [randomUUID(), botId, roleId],
    );

    const list = await request(server)
      .get(`${API}/platform/users`)
      .query({ search: 'pu-bot-' })
      .set(...authHeader(superAdmin.token))
      .expect(200);
    expect(list.body.data.map((u: any) => u.id)).not.toContain(botId);

    await request(server)
      .patch(`${API}/platform/users/${botId}/email`)
      .set(...authHeader(superAdmin.token))
      .send({
        email: `pu-bot-renamed-${randomUUID().slice(0, 6)}@example.test`,
      })
      .expect(404);
    expect(await emailOf(botId)).toBe(botEmail);

    const roles = await request(server)
      .get(`${API}/platform/users/roles`)
      .set(...authHeader(superAdmin.token))
      .expect(200);
    expect(roles.body).toEqual(
      expect.arrayContaining([ROLE.OWNER, ROLE.MANAGER, ROLE.SUPER_ADMIN]),
    );
    expect(roles.body).not.toContain(ROLE.AI_BOT);
  });

  it('the bootstrap super admin (ADMIN_EMAIL seed) cannot be renamed (422 BOOTSTRAP_ADMIN)', async () => {
    const seeded = (
      process.env.ADMIN_EMAIL?.trim() || 'admin@local.test'
    ).toLowerCase();
    const rows = await e2e.dataSource.query(
      `SELECT id FROM users WHERE email = $1 AND deleted_at IS NULL`,
      [seeded],
    );
    if (!rows.length) return; // seed skipped in this environment — nothing to protect
    const res = await request(server)
      .patch(`${API}/platform/users/${rows[0].id}/email`)
      .set(...authHeader(superAdmin.token))
      .send({ email: `pu-boot-${randomUUID().slice(0, 6)}@example.test` })
      .expect(422);
    expect(JSON.stringify(res.body)).toContain('BOOTSTRAP_ADMIN');
    expect(await emailOf(rows[0].id)).toBe(seeded);
  });
});
