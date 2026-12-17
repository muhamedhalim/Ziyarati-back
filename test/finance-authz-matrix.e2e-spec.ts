/**
 * Spec 018, T124 — role × route authorization matrix (quickstart S9, FR-060–FR-073).
 *
 * Every finance route is read from the controllers' own decorators (so a new route
 * is covered the moment it exists), and the expected allow/deny comes from the
 * SPEC's permission table below — NOT from the seeded role data. A drift in either
 * the seed or a route's decorator therefore fails here.
 *
 * "Allowed" means the permission guard admits the request: any response other than
 * 401 or a `PERMISSION_DENIED` 403 (a 400/404/422 from validation or a missing
 * record is fine — the matrix proves the gate, not the business rule). "Denied"
 * means 403 `PERMISSION_DENIED`.
 */
import request from 'supertest';
import { randomUUID } from 'node:crypto';
import { METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import { RequestMethod } from '@nestjs/common';

import {
  createE2eApp,
  createOwnerFixture,
  grantSystemRole,
  authHeader,
  type E2eApp,
  type OwnerFixture,
} from './utils/whatsapp-e2e-app';

import { Branch } from '../src/entities/SaaS-Core/Branch';
import { BranchUser } from '../src/entities/Multi Branch/BranchUser';
import { Tenant } from '../src/entities/SaaS-Core/Tenant';
import { User } from '../src/entities/Auth&RBAC/User';
import { PERMISSION, ROLE } from '../src/rbac/rbac.constants';
import { PERMISSIONS_KEY } from '../src/modules/auth/decorators/permissions.decorator';
import { ANY_PERMISSIONS_KEY } from '../src/modules/auth/decorators/require-any-permission.decorator';
import { TreasuryController } from '../src/modules/treasury/treasury.controller';
import { ExpensesController } from '../src/modules/expenses/expenses.controller';
import { CompensationController } from '../src/modules/staff/compensation/compensation.controller';
import { FinancePeriodsController } from '../src/modules/finance-periods/finance-periods.controller';
import { FinanceSettingsController } from '../src/modules/finance-periods/finance-settings.controller';
import { FinancialAnalyticsController } from '../src/modules/analytics/financial-analytics.controller';
import { InvoiceController } from '../src/modules/payments/invoice.controller';
import { StaffSelfController } from '../src/modules/staff/staff-self.controller';

const API = '/api/v1';
const P = PERMISSION;

type RoleKey =
  | 'owner'
  | 'manager'
  | 'branchManager'
  | 'receptionist'
  | 'doctor'
  | 'nurse';
const ROLES: RoleKey[] = [
  'owner',
  'manager',
  'branchManager',
  'receptionist',
  'doctor',
  'nurse',
];

/** The spec's permission table (spec.md §Roles and permissions), one row per permission. */
const SPEC: Record<string, RoleKey[]> = {
  [P.APPOINTMENTS_PAYMENT_COLLECT]: ['owner', 'manager', 'receptionist'],
  // Front desk (CashRegisterShifts1730191300000): the receptionist reads payments and invoices
  // (details, history, printing) and refunds through the server-side refund policy.
  [P.PAYMENTS_READ]: ['owner', 'manager', 'branchManager', 'receptionist'],
  [P.INVOICES_READ]: ['owner', 'manager', 'branchManager', 'receptionist'],
  [P.PAYMENTS_MANAGE]: ['owner', 'manager'],
  [P.INVOICES_MANAGE]: ['owner', 'manager'],
  [P.REFUNDS_MANAGE]: ['owner', 'manager', 'receptionist'],
  [P.EXPENSES_READ]: ['owner', 'manager', 'branchManager'],
  [P.EXPENSES_CREATE]: ['owner', 'manager', 'branchManager', 'receptionist'],
  [P.EXPENSES_MANAGE]: ['owner', 'manager', 'branchManager'],
  [P.EXPENSES_CONFIGURE]: ['owner', 'manager'],
  [P.TREASURY_READ]: ['owner', 'manager', 'branchManager'],
  [P.TREASURY_MANAGE]: ['owner', 'manager'],
  [P.TREASURY_ADJUST_PROPOSE]: ['owner', 'manager'],
  [P.TREASURY_ADJUST_APPROVE]: ['owner'],
  [P.CASH_CLOSE_SUBMIT]: ['owner', 'manager', 'branchManager', 'receptionist'],
  // cash register shifts: operate own / read reports / close a colleague's shift
  [P.CASH_SHIFT_OPERATE]: ['owner', 'manager', 'branchManager', 'receptionist'],
  [P.CASH_SHIFT_READ]: ['owner', 'manager', 'branchManager'],
  [P.CASH_SHIFT_MANAGE]: ['owner', 'manager'],
  [P.COMPENSATION_READ]: ['owner', 'manager'],
  [P.COMPENSATION_MANAGE]: ['owner', 'manager'],
  [P.COMPENSATION_PAYOUT_REQUEST]: ['owner', 'manager'],
  [P.COMPENSATION_PAYOUT_EXECUTE]: ['owner'],
  [P.COMPENSATION_READ_OWN]: ['doctor'],
  [P.FINANCE_ANALYTICS_READ]: ['owner', 'manager', 'branchManager'],
  [P.FINANCE_PERIOD_CLOSE]: ['owner'],
  [P.TREASURY_OPENING_SET]: ['owner'],
  [P.FINANCE_SETTINGS_MANAGE]: ['owner'],
};

const holds = (role: RoleKey, slug: string): boolean => {
  const roles = SPEC[slug];
  if (!roles)
    throw new Error(
      `Permission "${slug}" guards a finance route but is not in the spec table of this matrix — add it (or the route is gated by an undocumented permission).`,
    );
  return roles.includes(role);
};

interface RouteUnderTest {
  label: string;
  method: 'get' | 'post' | 'put' | 'patch' | 'delete';
  path: string;
  all: string[];
  any: string[];
}

const METHODS: Record<number, RouteUnderTest['method']> = {
  [RequestMethod.GET]: 'get',
  [RequestMethod.POST]: 'post',
  [RequestMethod.PUT]: 'put',
  [RequestMethod.PATCH]: 'patch',
  [RequestMethod.DELETE]: 'delete',
};

/** Every route of `controller` accepted by `include`, with the permissions it declares. */
function routesOf(
  controller: new (...a: never[]) => object,
  include: (path: string, method: string) => boolean = () => true,
): RouteUnderTest[] {
  const base: string = Reflect.getMetadata(PATH_METADATA, controller) ?? '';
  const out: RouteUnderTest[] = [];
  for (const name of Object.getOwnPropertyNames(controller.prototype)) {
    const fn = (controller.prototype as Record<string, unknown>)[name];
    if (typeof fn !== 'function') continue;
    const m = Reflect.getMetadata(METHOD_METADATA, fn);
    const p = Reflect.getMetadata(PATH_METADATA, fn);
    if (m === undefined || p === undefined) continue;
    const method = METHODS[m as number];
    if (!method) continue;
    const sub = String(p).replace(/^\/+|\/+$/g, '');
    const path = `/${[base, sub].filter(Boolean).join('/')}`
      .replace(/:[A-Za-z]+/g, () => randomUUID())
      .replace(/\/+$/, '');
    if (!include(path, method)) continue;
    out.push({
      label: `${method.toUpperCase()} ${path.replace(/[0-9a-f-]{36}/g, ':id')}`,
      method,
      path,
      all: Reflect.getMetadata(PERMISSIONS_KEY, fn) ?? [],
      any: Reflect.getMetadata(ANY_PERMISSIONS_KEY, fn) ?? [],
    });
  }
  return out;
}

const ROUTES: RouteUnderTest[] = [
  ...routesOf(TreasuryController),
  ...routesOf(ExpensesController),
  ...routesOf(CompensationController),
  ...routesOf(FinancePeriodsController),
  ...routesOf(FinanceSettingsController),
  ...routesOf(FinancialAnalyticsController),
  // The finance additions to existing controllers.
  ...routesOf(
    InvoiceController,
    (p) => /\/void$/.test(p) || /uninvoiced-visits$/.test(p),
  ),
  ...routesOf(StaffSelfController, (p) => /\/me\/compensation\//.test(p)),
];

describe('Finance — role × route authorization matrix (spec 018 T124)', () => {
  let e2e: E2eApp;
  let owner: OwnerFixture;
  const tokens = {} as Record<RoleKey, string>;
  const http = () => request(e2e.app.getHttpServer());

  const signFor = (userId: string, tenantId: string) =>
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

  const staffUser = async (slug: string, label: string, branchId?: string) => {
    const ds = e2e.dataSource;
    const suffix = `${label}-${randomUUID().slice(0, 8)}`.toLowerCase();
    const user = await ds.getRepository(User).save(
      ds.getRepository(User).create({
        tenant: { id: owner.tenantId } as Tenant,
        email: `${suffix}@example.test`,
        full_name: `Matrix ${suffix}`,
        is_active: true,
      }),
    );
    await grantSystemRole(e2e, user.id, slug);
    if (branchId)
      await ds.getRepository(BranchUser).save({
        tenant: { id: owner.tenantId } as Tenant,
        branch: { id: branchId } as Branch,
        user: { id: user.id } as User,
      });
    return signFor(user.id, owner.tenantId);
  };

  beforeAll(async () => {
    e2e = await createE2eApp();
    owner = await createOwnerFixture(e2e, 'authz-matrix');
    const branch = await e2e.dataSource.getRepository(Branch).save(
      e2e.dataSource.getRepository(Branch).create({
        tenant: { id: owner.tenantId } as Tenant,
        name: 'Matrix Branch',
        timezone: 'UTC',
        is_active: true,
      }),
    );
    tokens.owner = owner.token;
    tokens.manager = await staffUser(ROLE.MANAGER, 'mgr');
    tokens.branchManager = await staffUser(
      ROLE.BRANCH_MANAGER,
      'bm',
      branch.id,
    );
    tokens.receptionist = await staffUser(ROLE.RECEPTIONIST, 'rec', branch.id);
    tokens.doctor = await staffUser(ROLE.DOCTOR, 'doc');
    tokens.nurse = await staffUser(ROLE.NURSE, 'nur');
  }, 120_000);

  afterAll(async () => {
    await e2e.app.close();
  });

  const call = (r: RouteUnderTest, token: string) => {
    const req = http()
      [r.method](`${API}${r.path}`)
      .set(...authHeader(token));
    if (r.method !== 'get') req.set('Idempotency-Key', `m-${randomUUID()}`);
    return r.method === 'get' ? req : req.send({});
  };

  it('finds the finance routes to check', () => {
    expect(ROUTES.length).toBeGreaterThan(60);
    // Every route declares a permission gate; none is guarded only by "any authenticated user".
    expect(ROUTES.filter((r) => r.all.length + r.any.length === 0)).toEqual([]);
  });

  it('every permission a finance route needs is in the spec table', () => {
    const slugs = new Set(ROUTES.flatMap((r) => [...r.all, ...r.any]));
    for (const slug of slugs) expect(() => holds('owner', slug)).not.toThrow();
  });

  it('allows exactly the roles the spec grants, and denies the rest with PERMISSION_DENIED', async () => {
    const wrong: string[] = [];
    let checks = 0;
    for (const r of ROUTES) {
      for (const role of ROLES) {
        const allowed =
          r.all.every((s) => holds(role, s)) &&
          (r.any.length === 0 || r.any.some((s) => holds(role, s)));
        const res = await call(r, tokens[role]);
        checks += 1;
        const denied =
          res.status === 403 && res.body?.code === 'PERMISSION_DENIED';
        if (allowed && (res.status === 401 || denied))
          wrong.push(
            `${r.label} as ${role}: expected ALLOW, got ${res.status} ${res.body?.code ?? ''}`,
          );
        if (!allowed && !denied)
          wrong.push(
            `${r.label} as ${role}: expected PERMISSION_DENIED, got ${res.status} ${res.body?.code ?? ''}`,
          );
      }
    }
    expect(checks).toBe(ROUTES.length * ROLES.length);
    expect(wrong).toEqual([]);
  }, 600_000);

  it('an unauthenticated caller gets 401 on every finance route', async () => {
    const wrong: string[] = [];
    for (const r of ROUTES) {
      const req = http()[r.method](`${API}${r.path}`);
      const res = await (r.method === 'get' ? req : req.send({}));
      if (res.status !== 401) wrong.push(`${r.label}: ${res.status}`);
    }
    expect(wrong).toEqual([]);
  }, 300_000);

  it('a doctor reaches only their own statement, never another doctor’s', async () => {
    const own = ROUTES.filter((r) => /\/me\/compensation\//.test(r.path));
    // Pinned by name: if these move to another controller, point `ROUTES` at it.
    expect(own.map((r) => r.label).sort()).toEqual([
      'GET /staff/me/compensation/payouts',
      'GET /staff/me/compensation/statement',
    ]);
    for (const r of own)
      expect((await call(r, tokens.doctor)).status).not.toBe(403);
    const others = ROUTES.filter((r) => r.path.startsWith('/compensation/'));
    for (const r of others) {
      const res = await call(r, tokens.doctor);
      expect(res.status).toBe(403);
    }
  });
});
