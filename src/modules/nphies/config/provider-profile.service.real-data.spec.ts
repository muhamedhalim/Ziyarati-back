/**
 * NPHIES spec 020, task T045 — provider-profile resolution against REAL Postgres: a branch-level
 * profile wins, the clinic-level profile is the fallback, environments never mix, and another tenant's
 * profile is never visible. Synthetic data only; removes everything it creates.
 */
import { randomUUID } from 'node:crypto';
import type { DataSource } from 'typeorm';

import { AuditLog } from '../../../entities/Auth&RBAC/AuditLog';
import { NphiesProviderProfile } from '../../../entities/Nphies/NphiesProviderProfile';
import { ActivityAuditService } from '../../activity-log/activity-audit.service';
import { SeedDataSource } from '../../../seed/data-source';
import {
  deleteTenantRows,
  removeSyntheticNphiesRows,
} from '../test-support/nphies-test-cleanup';
import { NphiesProviderProfileService } from './provider-profile.service';

describe('NphiesProviderProfileService — real Postgres (T045)', () => {
  let ds: DataSource;
  let svc: NphiesProviderProfileService;
  const suffix = randomUUID().slice(0, 8);
  const tenantIds: string[] = [];
  let tenantA = '';
  let tenantB = '';
  let branchA1 = '';
  let branchA2 = '';
  const ids: Record<string, string> = {};

  const mkTenant = async (tag: string) => {
    const slug = `nphies-prof-${tag}-${suffix}`;
    const [t] = await ds.query(
      `INSERT INTO tenants (name, slug, contact_email, approval_status, is_active, created_at)
       VALUES ($1, $2, $3, 'APPROVED', true, now() at time zone 'utc') RETURNING id`,
      [`NPHIES prof ${tag}`, slug, `${slug}@example.test`],
    );
    tenantIds.push(t.id);
    return t.id as string;
  };
  const mkBranch = async (tenantId: string, name: string) =>
    (
      await ds.query(
        `INSERT INTO branches (name, "tenantId") VALUES ($1, $2) RETURNING id`,
        [name, tenantId],
      )
    )[0].id as string;
  const mkProfile = async (
    tenantId: string,
    environment: string,
    branchId: string | null,
  ) =>
    (
      await ds.query(
        `INSERT INTO nphies_provider_profiles ("tenantId", "branchId", environment, licence_system, licence_value, display_name)
         VALUES ($1, $2, $3, 'https://example.invalid/sys', $4, 'Synthetic') RETURNING id`,
        [tenantId, branchId, environment, `PROF-${randomUUID().slice(0, 10)}`],
      )
    )[0].id as string;

  beforeAll(async () => {
    ds = await SeedDataSource.initialize();
    svc = new NphiesProviderProfileService(
      ds.getRepository(NphiesProviderProfile),
      new ActivityAuditService(ds.getRepository(AuditLog)),
    );
    tenantA = await mkTenant('a');
    tenantB = await mkTenant('b');
    branchA1 = await mkBranch(tenantA, 'A1');
    branchA2 = await mkBranch(tenantA, 'A2');
    ids.clinicSim = await mkProfile(tenantA, 'simulated', null);
    ids.branchSim = await mkProfile(tenantA, 'simulated', branchA1);
    ids.clinicOba = await mkProfile(tenantA, 'oba', null);
    ids.otherTenant = await mkProfile(tenantB, 'simulated', null);
  });

  afterAll(async () => {
    await removeSyntheticNphiesRows(ds, async (m) => {
      await deleteTenantRows(
        m,
        ['nphies_provider_profiles', 'branches'],
        tenantIds,
      );
      await m.query(`DELETE FROM audit_logs WHERE "tenantId" = ANY($1)`, [
        tenantIds,
      ]);
      await m.query(`DELETE FROM tenants WHERE id = ANY($1)`, [tenantIds]);
      await m.query(`DELETE FROM users WHERE email = $1`, [
        `nphies-reviewer-${suffix}@example.test`,
      ]);
    });
    await ds.destroy();
  });

  it('a branch with its own profile gets it', async () => {
    expect(
      (await svc.resolveForBranch(tenantA, 'simulated', branchA1)).id,
    ).toBe(ids.branchSim);
  });

  it('a branch without one falls back to the clinic-level profile', async () => {
    expect(
      (await svc.resolveForBranch(tenantA, 'simulated', branchA2)).id,
    ).toBe(ids.clinicSim);
  });

  it('never mixes environments', async () => {
    expect((await svc.resolveForBranch(tenantA, 'oba', branchA1)).id).toBe(
      ids.clinicOba,
    );
    await expect(
      svc.resolveForBranch(tenantA, 'production', branchA1),
    ).rejects.toMatchObject({
      publicContext: { reason: 'NPHIES_PROFILE_NOT_FOUND' },
    });
  });

  it("never returns another tenant's profile, even by id", async () => {
    expect(
      (await svc.resolveForBranch(tenantB, 'simulated', branchA1)).id,
    ).toBe(ids.otherTenant);
    await expect(
      svc.getForTenant(tenantA, ids.otherTenant),
    ).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
    expect((await svc.getForTenant(tenantA, ids.clinicSim)).id).toBe(
      ids.clinicSim,
    );
  });

  describe('T046 licence lock, verification and change (Q51)', () => {
    let REVIEWER = '';
    beforeAll(async () => {
      // a real user: the audit row has a foreign key to the acting user
      const [user] = await ds.query(
        `INSERT INTO users (email, full_name, is_active) VALUES ($1, 'NPHIES reviewer', true) RETURNING id`,
        [`nphies-reviewer-${suffix}@example.test`],
      );
      REVIEWER = user.id;
    });
    const row = async (id: string) =>
      (
        await ds.query(`SELECT * FROM nphies_provider_profiles WHERE id = $1`, [
          id,
        ])
      )[0];
    const auditCount = async (action: string, entityId: string) =>
      Number(
        (
          await ds.query(
            `SELECT count(*)::int AS n FROM audit_logs WHERE action = $1 AND entity_id = $2`,
            [action, entityId],
          )
        )[0].n,
      );

    it('a tenant edit of a registered profile licence returns 409 and the row is unchanged', async () => {
      const id = await mkProfile(tenantA, 'production', null);
      await ds.query(
        `UPDATE nphies_provider_profiles SET status = 'REGISTERED' WHERE id = $1`,
        [id],
      );
      const before = await row(id);
      await expect(
        svc.updateForTenant(
          tenantA,
          id,
          { licenceValue: 'CHANGED', branchId: branchA1 },
          null,
        ),
      ).rejects.toMatchObject({
        code: 'CONFLICT',
        publicContext: { reason: 'NPHIES_PROFILE_LICENCE_LOCKED' },
      });
      const after = await row(id);
      expect(after.licence_value).toBe(before.licence_value);
      expect(after.branchId).toBe(before.branchId);
      expect(after.updated_at).toEqual(before.updated_at);
    });

    it('the platform verifies a licence: it is recorded, audited, and null before', async () => {
      const id = await mkProfile(tenantA, 'production', branchA2);
      const created = await row(id);
      expect(created.licence_verified_at).toBeNull();
      const licence = created.licence_value as string;
      const saved = await svc.verifyLicence(
        id,
        {
          licenceValue: licence,
          issuingAuthority: 'Synthetic Saudi authority',
          facilityName: 'Synthetic Clinic LLC',
          validFrom: '2026-01-01',
          validUntil: '2027-12-31',
          evidenceRef: 'ticket-real-1',
        },
        REVIEWER,
        new Date('2026-11-28T10:00:00Z'),
      );
      expect(saved.licenceVerifiedAt).toEqual(new Date('2026-11-28T10:00:00Z'));
      const after = await row(id);
      expect(after.licence_verified_by_user_id).toBe(REVIEWER);
      expect(after.licence_verification_ref).toBe('ticket-real-1');
      const [{ until }] = await ds.query(
        `SELECT licence_valid_until::text AS until FROM nphies_provider_profiles WHERE id = $1`,
        [id],
      );
      expect(until).toBe('2027-12-31');
      expect(
        await auditCount('nphies.provider_profile.licence_verified', id),
      ).toBe(1);
    });

    it('an expired licence is refused and nothing is recorded or audited', async () => {
      const id = await mkProfile(tenantB, 'production', null);
      const licence = (await row(id)).licence_value as string;
      await expect(
        svc.verifyLicence(
          id,
          {
            licenceValue: licence,
            issuingAuthority: 'A',
            facilityName: 'F',
            validFrom: '2024-01-01',
            validUntil: '2025-01-01',
            evidenceRef: 'e',
          },
          REVIEWER,
          new Date('2026-11-28T10:00:00Z'),
        ),
      ).rejects.toMatchObject({ publicContext: { detail: 'EXPIRED' } });
      expect((await row(id)).licence_verified_at).toBeNull();
      expect(
        await auditCount('nphies.provider_profile.licence_verified', id),
      ).toBe(0);
    });

    it('a licence change clears the verification, is audited, and a duplicate licence is a 409', async () => {
      const id = await mkProfile(tenantA, 'production', null).catch(
        async () =>
          (
            await ds.query(
              `SELECT id FROM nphies_provider_profiles WHERE "tenantId" = $1 AND environment = 'production' AND "branchId" IS NULL`,
              [tenantA],
            )
          )[0].id as string,
      );
      const licence = (await row(id)).licence_value as string;
      await svc.verifyLicence(
        id,
        {
          licenceValue: licence,
          issuingAuthority: 'A',
          facilityName: 'F',
          validFrom: '2026-01-01',
          validUntil: '2027-12-31',
          evidenceRef: 'e1',
        },
        REVIEWER,
        new Date('2026-11-28T10:00:00Z'),
      );
      const changed = await svc.changeLicence(
        id,
        {
          licenceSystem: 'https://example.invalid/sys',
          licenceValue: `RENEWED-${suffix}`,
          reason: 'LICENCE_RENEWED',
          evidenceRef: 'e2',
        },
        REVIEWER,
      );
      expect(changed.licenceValue).toBe(`RENEWED-${suffix}`);
      const after = await row(id);
      expect(after.licence_verified_at).toBeNull();
      expect(after.licence_verified_by_user_id).toBeNull();
      expect(after.licence_verification_ref).toBeNull();
      expect(after.licence_valid_from).toBeNull();
      expect(
        await auditCount('nphies.provider_profile.licence_changed', id),
      ).toBe(1);

      // another profile of the same environment cannot take the same licence
      const other = await mkProfile(tenantB, 'production', null).catch(
        async () =>
          (
            await ds.query(
              `SELECT id FROM nphies_provider_profiles WHERE "tenantId" = $1 AND environment = 'production' AND "branchId" IS NULL`,
              [tenantB],
            )
          )[0].id as string,
      );
      await expect(
        svc.changeLicence(
          other,
          {
            licenceSystem: 'https://example.invalid/sys',
            licenceValue: `RENEWED-${suffix}`,
            reason: 'TEST',
            evidenceRef: 'e3',
          },
          REVIEWER,
        ),
      ).rejects.toMatchObject({ code: 'CONFLICT' });
    });
  });
});
