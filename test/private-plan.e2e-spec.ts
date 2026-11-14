/**
 * "Private plan" (`subscription_plans.is_custom`), proven over real HTTP, real guards, real Postgres.
 *
 *  - a Super Admin can create one with the six managed limits, and it keeps the price/limits it was given
 *    (the flag changes visibility only);
 *  - it is hidden from clinics (tenant plan list), from the anonymous /public/plans catalogue, and a
 *    clinic cannot subscribe to it on its own (422);
 *  - a Super Admin CAN still assign it to a clinic from the admin panel (assign endpoint);
 *  - legacy limits (maxCustomers, maxWhatsappMessages, ...) are refused with 400 on create AND update,
 *    and a legacy `limitDeclarations` key is refused with 422.
 */
import request from 'supertest';
import { randomUUID } from 'node:crypto';

import {
  createE2eApp,
  createOwnerFixture,
  authHeader,
  cleanupTenant,
  type E2eApp,
  type OwnerFixture,
} from './utils/whatsapp-e2e-app';
import { setPaidMode, resetBillingMode } from './utils/subscription-e2e-fixtures';
import { User } from '../src/entities/Auth&RBAC/User';
import { UserRole } from '../src/entities/Auth&RBAC/UserRole';
import { Role } from '../src/entities/Auth&RBAC/Role';
import { ROLE } from '../src/rbac/rbac.constants';

const API = '/api/v1';
const LEGACY = [
  'maxWhatsappMessages', 'maxAiRequests', 'maxCustomers', 'maxCrmContacts', 'maxConversations',
  'maxUploadedFiles', 'maxApiCalls', 'maxEmails', 'maxInvoices', 'maxPayments', 'maxTransactions',
  'maxKnowledgeBaseFiles', 'maxTrainingFiles',
];

describe('Private plan — real Postgres', () => {
  let e2e: E2eApp;
  let superAdmin: { userId: string; token: string };
  let owner: OwnerFixture;
  const planIds: string[] = [];
  const http = () => request(e2e.app.getHttpServer());
  const data = (r: request.Response) => r.body.data ?? r.body;
  const adminPost = (path: string, body: object) =>
    http().post(`${API}${path}`).set(...authHeader(superAdmin.token)).send(body);

  const base = () => ({ name: `E2E Private ${randomUUID().slice(0, 8)}`, price: 321.5, billingCycle: 'MONTHLY' });
  const six = { maxStorageBytes: 5368709120, maxAiTokens: 2000000, maxUsers: 7, maxCampaigns: 11, maxBranches: 3, maxAppointments: 400 };

  beforeAll(async () => {
    e2e = await createE2eApp();
    await setPaidMode(e2e);
    const role = await e2e.dataSource.getRepository(Role).createQueryBuilder('r')
      .where('r.slug = :s', { s: ROLE.SUPER_ADMIN }).andWhere('r."tenantId" IS NULL').getOne();
    if (!role) throw new Error('super_admin role missing');
    const user = await e2e.dataSource.getRepository(User).save(
      e2e.dataSource.getRepository(User).create({
        tenant: undefined, email: `priv-sa-${randomUUID().slice(0, 8)}@example.test`, full_name: 'E2E private', is_active: true,
      }),
    );
    await e2e.dataSource.getRepository(UserRole).save(
      e2e.dataSource.getRepository(UserRole).create({ user: { id: user.id } as User, role: { id: role.id } as Role }),
    );
    superAdmin = {
      userId: user.id,
      token: await e2e.jwt.signAsync({ sub: user.id, tenantId: null, type: 'access' }, {
        secret: e2e.config.get<string>('JWT_ACCESS_SECRET', 'dev-access-secret'), expiresIn: '15m',
      }),
    };
    owner = await createOwnerFixture(e2e, 'private-plan-owner');
    // The assign endpoint is for a clinic with NO live subscription.
    await e2e.dataSource.query(`DELETE FROM subscriptions WHERE "tenantId" = $1`, [owner.tenantId]);
  }, 90_000);

  afterAll(async () => {
    if (!e2e) return;
    await e2e.dataSource.query(`DELETE FROM subscriptions WHERE "tenantId" = $1`, [owner?.tenantId]).catch(() => undefined);
    await e2e.dataSource.query(`DELETE FROM subscription_plans WHERE id = ANY($1)`, [planIds]).catch(() => undefined);
    await e2e.dataSource.query(`DELETE FROM user_roles WHERE "userId" = $1`, [superAdmin?.userId]).catch(() => undefined);
    await e2e.dataSource.query(`DELETE FROM users WHERE id = $1`, [superAdmin?.userId]).catch(() => undefined);
    if (owner) await cleanupTenant(e2e, owner.tenantId).catch(() => undefined);
    await resetBillingMode(e2e);
    await e2e.app.close();
  }, 60_000);

  let privateId: string;
  let publicId: string;

  it('creates a private plan; the flag changes visibility only (price and the six limits are stored as sent)', async () => {
    const res = await adminPost('/platform/billing/plans', { ...base(), ...six, isCustom: true });
    expect([200, 201]).toContain(res.status);
    privateId = data(res).id;
    planIds.push(privateId);
    expect(data(res)).toMatchObject({
      is_custom: true, price: '321.50', max_users: 7, max_campaigns: 11, max_branches: 3, max_appointments: 400,
      max_storage_bytes: '5368709120', max_ai_tokens: '2000000',
    });
    const pub = await adminPost('/platform/billing/plans', { ...base(), ...six, isCustom: false });
    publicId = data(pub).id;
    planIds.push(publicId);
  });

  it('is hidden from clinics and from the anonymous pricing catalogue, but listed for the admin', async () => {
    const tenantList = await http().get(`${API}/subscriptions/plans`).set(...authHeader(owner.token));
    expect(tenantList.status).toBe(200);
    const tenantIds = (data(tenantList) as Array<{ id: string }>).map((p) => p.id);
    expect(tenantIds).toContain(publicId);
    expect(tenantIds).not.toContain(privateId);

    const pubCatalog = await http().get(`${API}/public/plans`);
    const ids = (data(pubCatalog).plans as Array<{ id: string }>).map((p) => p.id);
    expect(ids).toContain(publicId);
    expect(ids).not.toContain(privateId);

    const adminList = await http().get(`${API}/platform/billing/plans`).set(...authHeader(superAdmin.token));
    expect((data(adminList) as Array<{ id: string }>).map((p) => p.id)).toContain(privateId);
  });

  it('a clinic cannot subscribe to a private plan on its own (422)', async () => {
    const res = await http().post(`${API}/subscriptions`).set(...authHeader(owner.token)).send({ planId: privateId });
    expect(res.status).toBe(422);
    const live = await e2e.dataSource.query(`SELECT 1 FROM subscriptions WHERE "tenantId" = $1`, [owner.tenantId]);
    expect(live).toHaveLength(0);
  });

  it('a Super Admin can still assign it to a clinic from the admin panel', async () => {
    const res = await adminPost(`/platform/billing/tenants/${owner.tenantId}/subscription/assign`, {
      planId: privateId, reason: 'Negotiated private plan', periodDays: 30,
    });
    expect(res.status).toBe(200);
    const [row] = await e2e.dataSource.query(`SELECT "planId", status FROM subscriptions WHERE "tenantId" = $1`, [owner.tenantId]);
    expect(row.planId).toBe(privateId);
    expect(row.status).toBe('ACTIVE');
  });

  it.each(LEGACY)('create refuses the legacy limit %s with 400 and stores nothing', async (key) => {
    const body = { ...base(), [key]: 5 };
    const before = await e2e.dataSource.query(`SELECT count(*)::int n FROM subscription_plans WHERE name = $1`, [body.name]);
    const res = await adminPost('/platform/billing/plans', body);
    expect(res.status).toBe(400);
    const after = await e2e.dataSource.query(`SELECT count(*)::int n FROM subscription_plans WHERE name = $1`, [body.name]);
    expect(after[0].n).toBe(before[0].n);
  });

  it.each(LEGACY)('update refuses the legacy limit %s with 400', async (key) => {
    const res = await http().patch(`${API}/platform/billing/plans/${publicId}`).set(...authHeader(superAdmin.token)).send({ [key]: 5 });
    expect(res.status).toBe(400);
  });

  it('refuses a legacy key in limitDeclarations (422) and invalid values for the six (400)', async () => {
    const dec = await adminPost('/platform/billing/plans', { ...base(), limitDeclarations: { maxCustomers: 'unlimited' } });
    expect(dec.status).toBe(422);
    for (const bad of [0, -1, 1.5, 'abc']) {
      const r = await adminPost('/platform/billing/plans', { ...base(), maxUsers: bad });
      expect(r.status).toBe(400);
    }
    const ok = await http().patch(`${API}/platform/billing/plans/${publicId}`).set(...authHeader(superAdmin.token))
      .send({ maxUsers: 9, maxCampaigns: null, limitDeclarations: { maxCampaigns: 'unlimited' } });
    expect(ok.status).toBe(200);
    expect(data(ok)).toMatchObject({ max_users: 9, max_campaigns: null, limit_declarations: { max_campaigns: 'unlimited' } });
  });
});
