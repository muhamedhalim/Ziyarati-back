/**
 * NPHIES spec 020, T179 - creating and listing provider profiles through the tenant API, against REAL Postgres.
 * A new profile starts DRAFT with every switch OFF, duplicates are a 409, a foreign branch is a 400, another clinic's profile
 * is never listed, and the create leaves one audit event with ids only.
 */
import { randomUUID } from 'node:crypto';
import type { DataSource } from 'typeorm';

import { AuditLog } from '../../../entities/Auth&RBAC/AuditLog';
import { NphiesProviderProfile } from '../../../entities/Nphies/NphiesProviderProfile';
import { SeedDataSource } from '../../../seed/data-source';
import { ActivityAuditService } from '../../activity-log/activity-audit.service';
import { NphiesProviderProfileService } from './provider-profile.service';

describe('NphiesProviderProfileService.createForTenant — real Postgres (T179)', () => {
  let ds: DataSource;
  let svc: NphiesProviderProfileService;
  const suffix = randomUUID().slice(0, 8);
  const tenants: string[] = [];
  let a = '';
  let b = '';
  let branchB = '';

  const mkTenant = async (tag: string) => {
    const [t] = await ds.query(
      `INSERT INTO tenants (name, slug, contact_email, approval_status, is_active, created_at)
       VALUES ($1, $2, $3, 'APPROVED', true, now() at time zone 'utc') RETURNING id`,
      [
        `Create ${tag}`,
        `cr-${tag}-${suffix}`,
        `cr-${tag}-${suffix}@example.test`,
      ],
    );
    tenants.push(t.id);
    return t.id as string;
  };
  const input = (over: Record<string, unknown> = {}) => ({
    environment: 'simulated' as const,
    displayName: 'Synthetic clinic',
    licenceSystem: 'https://example.invalid/sys',
    licenceValue: `CR-${randomUUID().slice(0, 8)}`,
    ...over,
  });

  beforeAll(async () => {
    ds = SeedDataSource.isInitialized
      ? SeedDataSource
      : await SeedDataSource.initialize();
    svc = new NphiesProviderProfileService(
      ds.getRepository(NphiesProviderProfile),
      new ActivityAuditService(ds.getRepository(AuditLog)),
    );
    a = await mkTenant('a');
    b = await mkTenant('b');
    const [br] = await ds.query(
      `INSERT INTO branches (name, "tenantId") VALUES ('B branch', $1) RETURNING id`,
      [b],
    );
    branchB = br.id;
  });

  afterAll(async () => {
    await ds.query(`DELETE FROM audit_logs WHERE "tenantId" = ANY($1)`, [
      tenants,
    ]);
    await ds.query(
      `DELETE FROM nphies_provider_profiles WHERE "tenantId" = ANY($1)`,
      [tenants],
    );
    await ds.query(`DELETE FROM branches WHERE "tenantId" = ANY($1)`, [
      tenants,
    ]);
    await ds.query(`DELETE FROM tenants WHERE id = ANY($1)`, [tenants]);
    await ds.destroy();
  });

  it('creates a DRAFT profile with production and the clinic switch OFF, and audits it with ids only', async () => {
    const p = await svc.createForTenant(a, input(), null);
    expect(p).toMatchObject({
      tenantId: a,
      status: 'DRAFT',
      productionEnabled: false,
      branchEnabled: false,
      licenceVerifiedAt: null,
    });
    const rows = await ds.query(
      `SELECT action, new_values FROM audit_logs WHERE "tenantId" = $1 AND entity_id = $2`,
      [a, p.id],
    );
    expect(rows).toEqual([
      {
        action: 'nphies.provider_profile.create',
        new_values: { environment: 'simulated', status: 'DRAFT' },
      },
    ]);
  });

  it('a second profile for the same environment and scope is a 409', async () => {
    await expect(svc.createForTenant(a, input(), null)).rejects.toMatchObject({
      publicContext: { reason: 'NPHIES_PROFILE_LICENCE_LOCKED' },
    });
  });

  it('a branch of another clinic is a 400, and nothing is created', async () => {
    await expect(
      svc.createForTenant(
        a,
        input({ environment: 'oba', branchId: branchB }),
        null,
      ),
    ).rejects.toMatchObject({
      publicContext: { reason: 'NPHIES_BRANCH_MISMATCH' },
    });
    const rows = await ds.query(
      `SELECT 1 FROM nphies_provider_profiles WHERE "tenantId" = $1 AND environment = 'oba'`,
      [a],
    );
    expect(rows).toHaveLength(0);
  });

  it("lists only this clinic's profiles", async () => {
    await svc.createForTenant(b, input({ environment: 'oba' }), null);
    const mine = await svc.listForTenant(a);
    expect(mine.every((p) => p.tenantId === a)).toBe(true);
    expect(mine).toHaveLength(1);
    expect(await svc.listForTenant(b)).toHaveLength(1);
  });

  it("a clinic cannot move its profile onto another clinic's branch by an edit either", async () => {
    const mine = (await svc.listForTenant(a))[0];
    await expect(
      svc.updateForTenant(a, mine.id, { branchId: branchB }, null),
    ).rejects.toMatchObject({
      publicContext: { reason: 'NPHIES_BRANCH_MISMATCH' },
    });
    const [row] = await ds.query(
      `SELECT "branchId" FROM nphies_provider_profiles WHERE id = $1`,
      [mine.id],
    );
    expect(row.branchId).toBeNull();
  });
});
