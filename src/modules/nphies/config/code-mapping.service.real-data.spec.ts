/**
 * NPHIES spec 020, task T054 — service to NPHIES code mapping against REAL Postgres, validated against the
 * T051 store with SYNTHETIC lists only (invented SYN-nnn codes, never official). Removes what it creates.
 */
import { randomUUID } from 'node:crypto';
import type { ConfigService } from '@nestjs/config';
import type { DataSource } from 'typeorm';

import { AuditLog } from '../../../entities/Auth&RBAC/AuditLog';
import { NphiesCode } from '../../../entities/Nphies/NphiesCode';
import { NphiesCodeMapping } from '../../../entities/Nphies/NphiesCodeMapping';
import { NphiesCodeSystem } from '../../../entities/Nphies/NphiesCodeSystem';
import { NphiesPayer } from '../../../entities/Nphies/NphiesPayer';
import { NphiesProviderProfile } from '../../../entities/Nphies/NphiesProviderProfile';
import { NphiesTenantPayer } from '../../../entities/Nphies/NphiesTenantPayer';
import { ROLE } from '../../../rbac/rbac.constants';
import { SeedDataSource } from '../../../seed/data-source';
import { ActivityAuditService } from '../../activity-log/activity-audit.service';
import {
  SyntheticCodeListSource,
  syntheticCodes,
} from '../test-support/synthetic-code-list';
import {
  deleteTenantRows,
  removeSyntheticNphiesRows,
} from '../test-support/nphies-test-cleanup';
import { NphiesCodeListImportService } from './code-list-import.service';
import { NphiesCodeMappingService } from './code-mapping.service';
import { NphiesProviderProfileService } from './provider-profile.service';
import { NphiesTenantPayerService } from './tenant-payer.service';

describe('NphiesCodeMappingService — real Postgres (T054)', () => {
  let ds: DataSource;
  let env = 'simulated';
  let svc: NphiesCodeMappingService;
  let lists: NphiesCodeListImportService;
  const suffix = randomUUID().slice(0, 8);
  const uri = `https://example.invalid/synthetic-map-${suffix}`;
  const admin = { id: randomUUID(), roles: [ROLE.SUPER_ADMIN] };
  const tenantIds: string[] = [];
  let tenantA = '';
  let tenantB = '';
  let serviceA = '';
  let serviceB = '';
  let payerId = '';
  let otherPayerId = '';
  const payerIds: string[] = [];

  const mkTenant = async (tag: string) => {
    const slug = `nphies-map-${tag}-${suffix}`;
    const [t] = await ds.query(
      `INSERT INTO tenants (name, slug, contact_email, approval_status, is_active, created_at)
       VALUES ($1, $2, $3, 'APPROVED', true, now() at time zone 'utc') RETURNING id`,
      [`NPHIES map ${tag}`, slug, `${slug}@example.test`],
    );
    tenantIds.push(t.id);
    return t.id as string;
  };
  const mkService = async (tenantId: string) =>
    (
      await ds.query(
        `INSERT INTO services ("tenantId", name, duration_minutes, public_slug) VALUES ($1, 'Synthetic service', 30, $2) RETURNING id`,
        [tenantId, `map-${randomUUID().slice(0, 12)}`],
      )
    )[0].id as string;
  const mkPayer = async () => {
    const id = (
      await ds.query(
        `INSERT INTO nphies_payers (environment, licence_system, licence_value, name_en, kind)
         VALUES ('simulated', 'https://example.invalid/sys', $1, 'Synthetic payer', 'HIC') RETURNING id`,
        [`MAP-PAYER-${randomUUID().slice(0, 10)}`],
      )
    )[0].id as string;
    payerIds.push(id);
    return id;
  };

  const input = (over: Record<string, unknown> = {}) =>
    ({
      serviceId: serviceA,
      claimType: 'PROFESSIONAL',
      codeSystemUri: uri,
      code: 'SYN-001',
      ...over,
    }) as never;

  beforeAll(async () => {
    ds = await SeedDataSource.initialize();
    const profiles = new NphiesProviderProfileService(
      ds.getRepository(NphiesProviderProfile),
      new ActivityAuditService(ds.getRepository(AuditLog)),
    );
    const tenantPayers = new NphiesTenantPayerService(
      ds.getRepository(NphiesTenantPayer),
      ds.getRepository(NphiesPayer),
      profiles,
    );
    lists = new NphiesCodeListImportService(
      ds.getRepository(NphiesCodeSystem),
      ds.getRepository(NphiesCode),
      ds,
    );
    const config = { get: () => env } as unknown as ConfigService;
    svc = new NphiesCodeMappingService(
      ds.getRepository(NphiesCodeMapping),
      ds.getRepository(NphiesCodeSystem),
      ds,
      lists,
      tenantPayers,
      config,
    );
    tenantA = await mkTenant('a');
    tenantB = await mkTenant('b');
    serviceA = await mkService(tenantA);
    serviceB = await mkService(tenantB);
    await lists.import(
      admin,
      new SyntheticCodeListSource(uri, '1', syntheticCodes(3)),
    );
    payerId = await mkPayer();
    otherPayerId = await mkPayer();
    const [profile] = await ds.query(
      `INSERT INTO nphies_provider_profiles ("tenantId", environment, licence_system, licence_value, display_name)
       VALUES ($1, 'simulated', 'https://example.invalid/sys', $2, 'Synthetic') RETURNING id`,
      [tenantA, `MAP-${randomUUID().slice(0, 10)}`],
    );
    await tenantPayers.link(tenantA, profile.id, payerId);
  });

  afterAll(async () => {
    await removeSyntheticNphiesRows(ds, async (m) => {
      await deleteTenantRows(
        m,
        [
          'nphies_code_mappings',
          'nphies_tenant_payers',
          'nphies_provider_profiles',
          'services',
        ],
        tenantIds,
      );
      await m.query(`DELETE FROM audit_logs WHERE "tenantId" = ANY($1)`, [
        tenantIds,
      ]);
      await m.query(`DELETE FROM tenants WHERE id = ANY($1)`, [tenantIds]);
      await m.query(
        `DELETE FROM nphies_codes WHERE code_system_id IN (SELECT id FROM nphies_code_systems WHERE uri = $1)`,
        [uri],
      );
      await m.query(`DELETE FROM nphies_code_systems WHERE uri = $1`, [uri]);
      await m.query(`DELETE FROM nphies_payers WHERE id = ANY($1)`, [payerIds]);
    });
    await ds.destroy();
  });

  it('maps a service to an imported code, and mapping the same thing again returns the same row', async () => {
    const m = await svc.map(tenantA, input({ internalCode: ' INT-1 ' }));
    expect(m).toMatchObject({
      tenantId: tenantA,
      serviceId: serviceA,
      claimType: 'PROFESSIONAL',
      internalCode: 'INT-1',
    });
    const again = await svc.map(tenantA, input());
    expect(again.id).toBe(m.id);
    expect(await svc.list(tenantA, serviceA)).toHaveLength(1);
    // a different claim type or code is a different mapping
    expect(
      (await svc.map(tenantA, input({ claimType: 'DENTAL' }))).id,
    ).not.toBe(m.id);
    expect((await svc.map(tenantA, input({ code: 'SYN-002' }))).id).not.toBe(
      m.id,
    );
  });

  it('rejects a free-text code, an unknown code system, and an unsupported claim type', async () => {
    for (const bad of [
      input({ code: 'FREE TEXT' }),
      input({ code: 'A00.0' }),
      input({ code: '' }),
      input({ codeSystemUri: `${uri}-other` }),
    ]) {
      await expect(svc.map(tenantA, bad)).rejects.toMatchObject({
        code: 'UNPROCESSABLE_ENTITY',
        publicContext: {
          reason: 'NPHIES_CODE_NOT_IMPORTED',
          detail: 'CODE_NOT_IN_IMPORTED_LIST',
        },
      });
    }
    await expect(
      svc.map(tenantA, input({ claimType: 'PHARMACY' })),
    ).rejects.toMatchObject({
      publicContext: { detail: 'CLAIM_TYPE_UNSUPPORTED' },
    });
    expect(
      (await svc.list(tenantA)).some(
        (m) => m.claimType === ('PHARMACY' as never),
      ),
    ).toBe(false);
  });

  it("refuses another clinic's service and a malformed id, and isolates the lists", async () => {
    await expect(
      svc.map(tenantA, input({ serviceId: serviceB })),
    ).rejects.toMatchObject({
      publicContext: { detail: 'SERVICE_NOT_FOUND' },
    });
    await expect(
      svc.map(tenantA, input({ serviceId: 'nope' })),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    const theirs = await svc.map(tenantB, input({ serviceId: serviceB }));
    expect((await svc.list(tenantB)).map((m) => m.id)).toEqual([theirs.id]);
    expect((await svc.list(tenantA)).map((m) => m.tenantId)).not.toContain(
      tenantB,
    );
    await expect(svc.remove(tenantA, theirs.id)).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
  });

  it('applies the validity date of the code and stores the clinic dates', async () => {
    await lists.import(
      admin,
      new SyntheticCodeListSource(uri, '2', [
        ...syntheticCodes(3),
        { code: 'SYN-DATED', validFrom: '2026-01-01', validTo: '2026-06-30' },
      ]),
    );
    await expect(
      svc.map(tenantA, input({ code: 'SYN-DATED', validFrom: '2025-12-01' })),
    ).rejects.toMatchObject({
      code: 'UNPROCESSABLE_ENTITY',
    });
    const ok = await svc.map(
      tenantA,
      input({
        code: 'SYN-DATED',
        validFrom: '2026-02-01',
        validTo: '2026-05-01',
      }),
    );
    expect(ok.validFrom).toBe('2026-02-01');
    expect(ok.validTo).toBe('2026-05-01');
  });

  it('records a per-payer validation only for a payer the clinic is linked to, and only once', async () => {
    const m = await svc.map(tenantA, input({ code: 'SYN-003' }));
    const first = await svc.recordPayerValidation(tenantA, m.id, payerId);
    expect(first.validatedWithPayerIds).toEqual([payerId]);
    const second = await svc.recordPayerValidation(tenantA, m.id, payerId);
    expect(second.validatedWithPayerIds).toEqual([payerId]);
    await expect(
      svc.recordPayerValidation(tenantA, m.id, otherPayerId),
    ).rejects.toMatchObject({
      publicContext: { reason: 'NPHIES_PAYER_NOT_FOUND' },
    });
    await expect(
      svc.recordPayerValidation(tenantB, m.id, payerId),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('refuses a synthetic list in OBA and production, but accepts it in the simulator', async () => {
    for (const blocked of ['oba', 'production']) {
      env = blocked;
      await expect(
        svc.map(tenantA, input({ code: 'SYN-002' })),
      ).rejects.toMatchObject({
        publicContext: { detail: 'SYNTHETIC_LIST_NOT_ALLOWED' },
      });
    }
    for (const allowed of ['simulated', 'disabled']) {
      env = allowed;
      await expect(
        svc.map(tenantA, input({ code: 'SYN-002' })),
      ).resolves.toBeDefined();
    }
    env = 'simulated';
  });

  it('removes only this clinic mapping', async () => {
    const mine = (await svc.list(tenantA))[0];
    await svc.remove(tenantA, mine.id);
    expect((await svc.list(tenantA)).some((m) => m.id === mine.id)).toBe(false);
    expect((await svc.list(tenantB)).length).toBeGreaterThan(0);
  });
});
