/**
 * NPHIES spec 020, task T050 — a clinic's contracted payers against REAL Postgres (the Q16 isolation
 * pattern): only registry payers can be linked, only in the profile's environment, and one clinic can
 * never see or touch another clinic's links. Synthetic data only; removes what it creates.
 */
import { randomUUID } from 'node:crypto';
import type { DataSource } from 'typeorm';

import { AuditLog } from '../../../entities/Auth&RBAC/AuditLog';
import { NphiesPayer } from '../../../entities/Nphies/NphiesPayer';
import { NphiesProviderProfile } from '../../../entities/Nphies/NphiesProviderProfile';
import { NphiesTenantPayer } from '../../../entities/Nphies/NphiesTenantPayer';
import { SeedDataSource } from '../../../seed/data-source';
import { ActivityAuditService } from '../../activity-log/activity-audit.service';
import {
  deleteTenantRows,
  removeSyntheticNphiesRows,
} from '../test-support/nphies-test-cleanup';
import { NphiesProviderProfileService } from './provider-profile.service';
import { NphiesTenantPayerService } from './tenant-payer.service';

describe('NphiesTenantPayerService — real Postgres (T050)', () => {
  let ds: DataSource;
  let svc: NphiesTenantPayerService;
  const suffix = randomUUID().slice(0, 8);
  const tenantIds: string[] = [];
  let tenantA = '';
  let tenantB = '';
  let profileA = '';
  let profileB = '';
  let profileAObaId = '';
  let payerSim = '';
  let payerOba = '';
  let payerInactive = '';

  const mkTenant = async (tag: string) => {
    const slug = `nphies-tp-${tag}-${suffix}`;
    const [t] = await ds.query(
      `INSERT INTO tenants (name, slug, contact_email, approval_status, is_active, created_at)
       VALUES ($1, $2, $3, 'APPROVED', true, now() at time zone 'utc') RETURNING id`,
      [`NPHIES tp ${tag}`, slug, `${slug}@example.test`],
    );
    tenantIds.push(t.id);
    return t.id as string;
  };
  const mkProfile = async (tenantId: string, environment: string) =>
    (
      await ds.query(
        `INSERT INTO nphies_provider_profiles ("tenantId", environment, licence_system, licence_value, display_name)
         VALUES ($1, $2, 'https://example.invalid/sys', $3, 'Synthetic') RETURNING id`,
        [tenantId, environment, `TP-${randomUUID().slice(0, 10)}`],
      )
    )[0].id as string;
  const mkPayer = async (environment: string, active = true) =>
    (
      await ds.query(
        `INSERT INTO nphies_payers (environment, licence_system, licence_value, name_en, kind, is_active)
         VALUES ($1, 'https://example.invalid/sys', $2, 'Synthetic payer', 'HIC', $3) RETURNING id`,
        [environment, `TP-PAYER-${randomUUID().slice(0, 10)}`, active],
      )
    )[0].id as string;

  beforeAll(async () => {
    ds = await SeedDataSource.initialize();
    const profiles = new NphiesProviderProfileService(
      ds.getRepository(NphiesProviderProfile),
      new ActivityAuditService(ds.getRepository(AuditLog)),
    );
    svc = new NphiesTenantPayerService(
      ds.getRepository(NphiesTenantPayer),
      ds.getRepository(NphiesPayer),
      profiles,
    );
    tenantA = await mkTenant('a');
    tenantB = await mkTenant('b');
    profileA = await mkProfile(tenantA, 'simulated');
    profileAObaId = await mkProfile(tenantA, 'oba');
    profileB = await mkProfile(tenantB, 'simulated');
    payerSim = await mkPayer('simulated');
    payerOba = await mkPayer('oba');
    payerInactive = await mkPayer('simulated', false);
  });

  afterAll(async () => {
    await removeSyntheticNphiesRows(ds, async (m) => {
      await deleteTenantRows(
        m,
        ['nphies_tenant_payers', 'nphies_provider_profiles'],
        tenantIds,
      );
      await m.query(`DELETE FROM tenants WHERE id = ANY($1)`, [tenantIds]);
      await m.query(`DELETE FROM nphies_payers WHERE id = ANY($1)`, [
        [payerSim, payerOba, payerInactive],
      ]);
    });
    await ds.destroy();
  });

  it('links a registry payer to a profile of this clinic', async () => {
    const link = await svc.link(tenantA, profileA, payerSim, {
      contractReference: '  CONTRACT-2026-001 ',
    });
    expect(link).toMatchObject({
      tenantId: tenantA,
      providerProfileId: profileA,
      payerId: payerSim,
      isActive: true,
      contractReference: 'CONTRACT-2026-001',
    });
    expect((await svc.list(tenantA, profileA)).map((l) => l.id)).toEqual([
      link.id,
    ]);
  });

  it('linking the same payer again updates the one link instead of duplicating it', async () => {
    const first = (await svc.list(tenantA, profileA))[0];
    await svc.update(tenantA, first.id, { isActive: false });
    const again = await svc.link(tenantA, profileA, payerSim);
    expect(again.id).toBe(first.id);
    expect(again.isActive).toBe(true);
    expect(await svc.list(tenantA, profileA)).toHaveLength(1);
  });

  it('refuses a payer that is not in the registry, is inactive, or is in another environment', async () => {
    for (const payer of [randomUUID(), payerInactive, payerOba]) {
      await expect(svc.link(tenantA, profileA, payer)).rejects.toMatchObject({
        code: 'NOT_FOUND',
        publicContext: { reason: 'NPHIES_PAYER_NOT_FOUND' },
      });
    }
    // the OBA payer is fine on the OBA profile
    await expect(
      svc.link(tenantA, profileAObaId, payerOba),
    ).resolves.toBeDefined();
  });

  it("isolation: another clinic cannot link to, list, update or remove this clinic's profile or links", async () => {
    const mine = (await svc.list(tenantA, profileA))[0];
    await expect(svc.link(tenantB, profileA, payerSim)).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
    await expect(svc.list(tenantB, profileA)).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
    await expect(
      svc.update(tenantB, mine.id, { isActive: false }),
    ).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
    await expect(svc.remove(tenantB, mine.id)).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
    await expect(svc.update(tenantB, 'not-a-uuid', {})).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
    // clinic B has its own, independent link to the same registry payer
    const theirs = await svc.link(tenantB, profileB, payerSim);
    expect(theirs.id).not.toBe(mine.id);
    expect((await svc.list(tenantB)).map((l) => l.id)).toEqual([theirs.id]);
    expect((await svc.list(tenantA)).map((l) => l.tenantId)).not.toContain(
      tenantB,
    );
    // and the unchanged link of clinic A is intact
    expect((await svc.getForTenant(tenantA, mine.id)).isActive).toBe(true);
  });

  it('removes only this clinic link', async () => {
    const mine = (await svc.list(tenantA, profileA))[0];
    await svc.remove(tenantA, mine.id);
    expect(await svc.list(tenantA, profileA)).toHaveLength(0);
    expect(await svc.list(tenantB)).toHaveLength(1);
  });
});
