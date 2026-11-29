/**
 * Shared fixtures of the NPHIES HTTP e2e suites (spec 020, Phase 3 close-out).
 *
 * Three clinics and five kinds of caller, all minted as real access JWTs against the REAL AppModule, so every request
 * passes the real JwtAuthGuard, ActiveTenantGuard, PermissionsGuard, subscription and feature guards:
 *
 *   clinic A  has the `nphies` feature   owner (all nine nphies.* slugs), receptionist (the real system role: only
 *                                        `nphies.eligibility.run`), readOnly (a custom role: only `nphies.read`),
 *                                        noNphies (a custom role with no nphies.* slug)
 *   clinic B  has the `nphies` feature   owner      (the OTHER tenant for every cross-tenant assertion)
 *   clinic C  has NO `nphies` feature    owner      (feature gate)
 *
 * Synthetic data only. `teardownNphiesWorld` removes every row this file created.
 */
import { randomUUID } from 'node:crypto';

import { Permission } from '../../src/entities/Auth&RBAC/Permission';
import { Role } from '../../src/entities/Auth&RBAC/Role';
import { RolePermission } from '../../src/entities/Auth&RBAC/RolePermission';
import { User } from '../../src/entities/Auth&RBAC/User';
import { UserRole } from '../../src/entities/Auth&RBAC/UserRole';
import { removeSyntheticNphiesRows } from '../../src/modules/nphies/test-support/nphies-test-cleanup';
import { PERMISSION } from '../../src/rbac/rbac.constants';
import {
  cleanupTenant,
  grantSystemRole,
  type E2eApp,
} from './whatsapp-e2e-app';
import {
  createSubscribedOwnerFixture,
  type SubscribedOwnerFixture,
} from './subscription-e2e-fixtures';

export const API = '/api/v1';

export interface Actor {
  userId: string;
  tenantId: string;
  token: string;
}

export interface NphiesWorld {
  a: SubscribedOwnerFixture;
  b: SubscribedOwnerFixture;
  c: SubscribedOwnerFixture;
  receptionist: Actor;
  readOnly: Actor;
  noNphies: Actor;
  payerId: string;
  customerA: string;
  customerB: string;
  /** The identity number and the member id typed in, so a test can prove neither is ever echoed back. */
  identityA: string;
  memberIdA: string;
  planIds: string[];
  roleIds: string[];
}

export async function mintToken(
  e2e: E2eApp,
  userId: string,
  tenantId: string,
  expiresIn: number | '15m' = '15m',
  secret?: string,
): Promise<string> {
  return e2e.jwt.signAsync(
    { sub: userId, tenantId, type: 'access' },
    {
      secret:
        secret ??
        e2e.config.get<string>('JWT_ACCESS_SECRET', 'dev-access-secret'),
      expiresIn,
    },
  );
}

export async function userWithRoles(
  e2e: E2eApp,
  tenantId: string,
  label: string,
  opts: { systemRole?: string; slugs?: string[] },
  roleIds: string[],
): Promise<Actor> {
  const users = e2e.dataSource.getRepository(User);
  const suffix = `${label}-${randomUUID().slice(0, 8)}`;
  const user = await users.save(
    users.create({
      tenant: { id: tenantId } as any,
      email: `nphies-${suffix}@example.test`,
      full_name: `NPHIES ${suffix}`,
      is_active: true,
    }),
  );
  if (opts.systemRole) {
    await grantSystemRole(e2e, user.id, opts.systemRole);
  } else {
    const roles = e2e.dataSource.getRepository(Role);
    const perms = opts.slugs?.length
      ? await e2e.dataSource
          .getRepository(Permission)
          .createQueryBuilder('p')
          .where('p.slug IN (:...slugs)', { slugs: opts.slugs })
          .getMany()
      : [];
    if (perms.length !== (opts.slugs ?? []).length) {
      throw new Error(
        `Seeded permissions missing for: ${(opts.slugs ?? []).join(', ')}`,
      );
    }
    const role = await roles.save(
      roles.create({
        tenant: { id: tenantId } as any,
        name: `NPHIES ${suffix}`,
        slug: `nphies-${suffix}`,
        is_system: false,
      }),
    );
    roleIds.push(role.id);
    const rp = e2e.dataSource.getRepository(RolePermission);
    if (perms.length)
      await rp.save(perms.map((p) => rp.create({ role, permission: p })));
    const ur = e2e.dataSource.getRepository(UserRole);
    await ur.save(
      ur.create({
        user: { id: user.id } as User,
        role: { id: role.id } as Role,
      }),
    );
  }
  return {
    userId: user.id,
    tenantId,
    token: await mintToken(e2e, user.id, tenantId),
  };
}

const phone = () =>
  `+9665${randomUUID().replace(/\D/g, '').padEnd(8, '1').slice(0, 8)}`;

export async function seedNphiesWorld(
  e2e: E2eApp,
  environment: 'simulated' | 'oba' | 'production' = 'simulated',
): Promise<NphiesWorld> {
  const ds = e2e.dataSource;
  const a = await createSubscribedOwnerFixture(e2e, 'nph-a', {}, ['nphies']);
  const b = await createSubscribedOwnerFixture(e2e, 'nph-b', {}, ['nphies']);
  const c = await createSubscribedOwnerFixture(e2e, 'nph-c', {}, []);
  const roleIds: string[] = [];
  const receptionist = await userWithRoles(
    e2e,
    a.tenantId,
    'recep',
    { systemRole: 'receptionist' },
    roleIds,
  );
  const readOnly = await userWithRoles(
    e2e,
    a.tenantId,
    'read',
    { slugs: [PERMISSION.NPHIES_READ] },
    roleIds,
  );
  const noNphies = await userWithRoles(
    e2e,
    a.tenantId,
    'none',
    { slugs: [] },
    roleIds,
  );

  const [payer] = await ds.query(
    `INSERT INTO nphies_payers (environment, licence_system, licence_value, name_en, kind)
     VALUES ($1, 'https://example.invalid/sys', $2, 'Synthetic payer', 'HIC') RETURNING id`,
    [environment, `HTTP-PAYER-${randomUUID().slice(0, 8)}`],
  );
  for (const tenantId of [a.tenantId, b.tenantId]) {
    const [profile] = await ds.query(
      `INSERT INTO nphies_provider_profiles ("tenantId", "branchId", environment, licence_system, licence_value, display_name, branch_enabled)
       VALUES ($1, NULL, $2, 'https://example.invalid/sys', $3, 'Synthetic', true) RETURNING id`,
      [tenantId, environment, `HTTP-${randomUUID().slice(0, 10)}`],
    );
    await ds.query(
      `INSERT INTO nphies_tenant_payers ("tenantId", provider_profile_id, payer_id) VALUES ($1, $2, $3)`,
      [tenantId, profile.id, payer.id],
    );
  }
  const identityA = 'SYNTH-IDENTITY-4000000004';
  const customer = async (tenantId: string, identity: string) =>
    (
      await ds.query(
        `INSERT INTO customers ("tenantId", phone, national_id, national_id_type) VALUES ($1, $2, $3, 'NATIONAL_ID') RETURNING id`,
        [tenantId, phone(), identity],
      )
    )[0].id as string;

  return {
    a,
    b,
    c,
    receptionist,
    readOnly,
    noNphies,
    payerId: payer.id,
    customerA: await customer(a.tenantId, identityA),
    customerB: await customer(b.tenantId, 'SYNTH-IDENTITY-5000000005'),
    identityA,
    memberIdA: 'SYNTH-MEMBER-HTTP-7654321',
    planIds: [a.planId, b.planId, c.planId],
    roleIds,
  };
}

export async function teardownNphiesWorld(
  e2e: E2eApp,
  w: NphiesWorld,
): Promise<void> {
  const ds = e2e.dataSource;
  const tenantIds = [w.a.tenantId, w.b.tenantId, w.c.tenantId];
  await removeSyntheticNphiesRows(ds, async (m) => {
    await m.query(
      `DELETE FROM outbox_jobs WHERE payload->>'tenantId' = ANY($1)`,
      [tenantIds],
    );
    // Phase 5: claims first (a follow-up claim refers to its original), then the rest
    await m.query(
      `UPDATE nphies_claims SET related_claim_id = NULL WHERE "tenantId" = ANY($1)`,
      [tenantIds],
    );
    for (const table of [
      // Phase 6: advice, notices, communications, quarantine and poll runs reference claims, messages and evidence
      'nphies_payment_notices',
      'nphies_reconciliation_allocations',
      'nphies_payment_reconciliations',
      'nphies_communications',
      'nphies_quarantine',
      'nphies_poll_runs',
      'nphies_adjudication_items',
      'nphies_adjudications',
      'nphies_claim_items',
      'nphies_claim_diagnoses',
      'nphies_supporting_info',
      'nphies_claims',
      'nphies_code_mappings',
      'nphies_authorization_item_links',
      'nphies_adjudication_items',
      'nphies_adjudications',
      'nphies_authorization_items',
      'nphies_authorizations',
      'nphies_eligibility_checks',
      'insurance_coverages',
      'nphies_message_events',
      'nphies_exchange_evidence',
    ]) {
      await m.query(`DELETE FROM "${table}" WHERE "tenantId" = ANY($1)`, [
        tenantIds,
      ]);
    }
    // inbound rows (a recorded answer) reference the outbound ones: they go first
    await m.query(
      `DELETE FROM nphies_messages WHERE "tenantId" = ANY($1) AND direction = 'INBOUND'`,
      [tenantIds],
    );
    for (const table of [
      'nphies_messages',
      'nphies_tenant_payers',
      'nphies_provider_credentials',
      'nphies_provider_profiles',
    ]) {
      await m.query(`DELETE FROM "${table}" WHERE "tenantId" = ANY($1)`, [
        tenantIds,
      ]);
    }
    await m.query(`DELETE FROM nphies_payers WHERE id = $1`, [w.payerId]);
    await m.query(
      `DELETE FROM data_encryption_keys WHERE purpose = 'nphies-evidence'`,
    );
  });
  for (const tenantId of tenantIds) await cleanupTenant(e2e, tenantId);
  if (w.planIds.length) {
    await ds.query(`DELETE FROM subscription_plans WHERE id = ANY($1)`, [
      w.planIds,
    ]);
  }
}
