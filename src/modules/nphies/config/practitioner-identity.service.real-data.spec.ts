/**
 * NPHIES spec 020, task T047 — practitioner identities against REAL Postgres: tenant scoping, a foreign
 * staff id is a 404, the registration evidence is recorded separately and never by maintaining the
 * identity, and the specialty code must be an imported one. Synthetic data only; removes what it creates.
 */
import { randomUUID } from 'node:crypto';
import type { DataSource } from 'typeorm';

import { AuditLog } from '../../../entities/Auth&RBAC/AuditLog';
import { NphiesPractitionerIdentity } from '../../../entities/Nphies/NphiesPractitionerIdentity';
import { SeedDataSource } from '../../../seed/data-source';
import { ActivityAuditService } from '../../activity-log/activity-audit.service';
import {
  deleteTenantRows,
  removeSyntheticNphiesRows,
} from '../test-support/nphies-test-cleanup';
import { NphiesPractitionerIdentityService } from './practitioner-identity.service';

describe('NphiesPractitionerIdentityService — real Postgres (T047)', () => {
  let ds: DataSource;
  let svc: NphiesPractitionerIdentityService;
  const suffix = randomUUID().slice(0, 8);
  const tenantIds: string[] = [];
  let tenantA = '';
  let tenantB = '';
  let staffA = '';
  let staffB = '';
  let reviewer = '';
  let codeId = '';
  let systemId = '';

  const mkTenant = async (tag: string) => {
    const slug = `nphies-prac-${tag}-${suffix}`;
    const [t] = await ds.query(
      `INSERT INTO tenants (name, slug, contact_email, approval_status, is_active, created_at)
       VALUES ($1, $2, $3, 'APPROVED', true, now() at time zone 'utc') RETURNING id`,
      [`NPHIES prac ${tag}`, slug, `${slug}@example.test`],
    );
    tenantIds.push(t.id);
    return t.id as string;
  };
  const mkStaff = async (tenantId: string) =>
    (
      await ds.query(
        `INSERT INTO staff_profiles ("tenantId", public_slug) VALUES ($1, $2) RETURNING id`,
        [tenantId, `prac-${randomUUID().slice(0, 12)}`],
      )
    )[0].id as string;
  const row = async (staffId: string) =>
    (
      await ds.query(
        `SELECT * FROM nphies_practitioner_identities WHERE staff_profile_id = $1`,
        [staffId],
      )
    )[0];

  beforeAll(async () => {
    ds = await SeedDataSource.initialize();
    svc = new NphiesPractitionerIdentityService(
      ds.getRepository(NphiesPractitionerIdentity),
      ds,
      new ActivityAuditService(ds.getRepository(AuditLog)),
    );
    tenantA = await mkTenant('a');
    tenantB = await mkTenant('b');
    staffA = await mkStaff(tenantA);
    staffB = await mkStaff(tenantB);
    [{ id: reviewer }] = await ds.query(
      `INSERT INTO users (email, full_name, is_active) VALUES ($1, 'NPHIES practitioner reviewer', true) RETURNING id`,
      [`nphies-prac-reviewer-${suffix}@example.test`],
    );
    const [cs] = await ds.query(
      `INSERT INTO nphies_code_systems (uri, version) VALUES ($1, '1') RETURNING id`,
      [`https://example.invalid/prac-codes-${suffix}`],
    );
    systemId = cs.id;
    [{ id: codeId }] = await ds.query(
      `INSERT INTO nphies_codes (code_system_id, code) VALUES ($1, 'SYN-SPEC') RETURNING id`,
      [systemId],
    );
  });

  afterAll(async () => {
    await removeSyntheticNphiesRows(ds, async (m) => {
      await deleteTenantRows(
        m,
        ['nphies_practitioner_identities', 'staff_profiles'],
        tenantIds,
      );
      await m.query(`DELETE FROM audit_logs WHERE "tenantId" = ANY($1)`, [
        tenantIds,
      ]);
      await m.query(`DELETE FROM tenants WHERE id = ANY($1)`, [tenantIds]);
      await m.query(`DELETE FROM users WHERE id = $1`, [reviewer]);
      await m.query(`DELETE FROM nphies_codes WHERE code_system_id = $1`, [
        systemId,
      ]);
      await m.query(`DELETE FROM nphies_code_systems WHERE id = $1`, [
        systemId,
      ]);
    });
    await ds.destroy();
  });

  it("creates and updates the identity of this tenant's staff member", async () => {
    const created = await svc.upsert(tenantA, staffA, {
      practitionerLicenceSystem: 'https://example.invalid/practitioner',
      practitionerLicenceValue: 'PRACT-1',
    });
    expect(created.practitionerLicenceValue).toBe('PRACT-1');
    const updated = await svc.upsert(tenantA, staffA, {
      practitionerLicenceValue: 'PRACT-2',
      specialtyCodeId: codeId,
    });
    expect(updated.id).toBe(created.id); // one identity per staff member
    expect(updated.practitionerLicenceValue).toBe('PRACT-2');
    expect(updated.specialtyCodeId).toBe(codeId);
    expect((await svc.list(tenantA)).map((r) => r.staffProfileId)).toEqual([
      staffA,
    ]);
  });

  it("returns 404 for another tenant's staff member, for reads and writes, and writes nothing", async () => {
    await expect(
      svc.upsert(tenantA, staffB, { practitionerLicenceValue: 'X' }),
    ).rejects.toMatchObject({
      code: 'NOT_FOUND',
      publicContext: { reason: 'NPHIES_PRACTITIONER_NOT_FOUND' },
    });
    await expect(svc.get(tenantA, staffB)).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
    await expect(
      svc.recordRegistrationReview(tenantA, staffB, 'e', reviewer),
    ).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
    await expect(svc.remove(tenantA, staffB)).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
    await expect(svc.get(tenantA, 'not-a-uuid')).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
    expect(await row(staffB)).toBeUndefined();
  });

  it('maintaining the identity never sets the registration evidence; only the review call does, with an audit', async () => {
    const id = (await svc.get(tenantA, staffA)).id;
    const before = await row(staffA);
    expect(before.registration_evidence_ref).toBeNull();
    expect(before.registration_reviewed_by_user_id).toBeNull();
    expect(before.registration_reviewed_at).toBeNull();

    await svc.upsert(tenantA, staffA, { practitionerLicenceValue: 'PRACT-3' });
    expect((await row(staffA)).registration_reviewed_at).toBeNull();

    const reviewed = await svc.recordRegistrationReview(
      tenantA,
      staffA,
      ' ticket-prac-1 ',
      reviewer,
      new Date('2026-11-28T10:00:00Z'),
    );
    expect(reviewed.registrationEvidenceRef).toBe('ticket-prac-1');
    expect(reviewed.registrationReviewedByUserId).toBe(reviewer);
    expect(reviewed.registrationReviewedAt).toEqual(
      new Date('2026-11-28T10:00:00Z'),
    );
    const [{ n }] = await ds.query(
      `SELECT count(*)::int AS n FROM audit_logs WHERE action = 'nphies.practitioner_identity.registration_reviewed' AND entity_id = $1`,
      [id],
    );
    expect(Number(n)).toBe(1);

    // a later edit of the licence keeps the recorded review (it is not reset or overwritten)
    await svc.upsert(tenantA, staffA, { practitionerLicenceValue: 'PRACT-4' });
    expect((await row(staffA)).registration_evidence_ref).toBe('ticket-prac-1');
  });

  it('refuses a specialty code that is not in an imported list', async () => {
    await expect(
      svc.upsert(tenantA, staffA, { specialtyCodeId: randomUUID() }),
    ).rejects.toMatchObject({
      code: 'UNPROCESSABLE_ENTITY',
      publicContext: { reason: 'NPHIES_CODE_NOT_IMPORTED' },
    });
  });

  it('removes only this tenant identity', async () => {
    await svc.upsert(tenantB, staffB, { practitionerLicenceValue: 'B-1' });
    await svc.remove(tenantA, staffA);
    expect(await row(staffA)).toBeUndefined();
    expect(await row(staffB)).toBeDefined();
  });
});
