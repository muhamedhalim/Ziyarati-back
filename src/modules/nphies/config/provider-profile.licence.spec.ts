import { ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { validate } from 'class-validator';
import { plainToInstance } from 'class-transformer';
import type { Repository } from 'typeorm';

import { NphiesProviderProfile } from '../../../entities/Nphies/NphiesProviderProfile';
import { ROLE } from '../../../rbac/rbac.constants';
import type { ActivityAuditService } from '../../activity-log/activity-audit.service';
import { RolesGuard } from '../../auth/guards/roles.guard';
import { ChangeLicenceDto, VerifyLicenceDto } from './dto/platform-profile.dto';
import { PlatformNphiesController } from './platform-nphies.controller';
import {
  LICENCE_LOCKED_STATUSES,
  NPHIES_PROFILE_AUDIT,
  NphiesProviderProfileService,
} from './provider-profile.service';

/**
 * NPHIES spec 020, T046 (R-36, OD-07, quickstart Q51): the licence lock, the platform licence
 * verification and the licence change. All values are synthetic.
 */
const TENANT = '11111111-1111-4111-8111-111111111111';
const PROFILE_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const BRANCH = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const REVIEWER = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const NOW = new Date('2026-11-28T10:00:00.000Z');

const freshProfile = (over: Partial<NphiesProviderProfile> = {}) =>
  ({
    id: PROFILE_ID,
    tenantId: TENANT,
    environment: 'simulated',
    branchId: null,
    status: 'DRAFT',
    displayName: 'Synthetic clinic',
    licenceSystem: 'https://example.invalid/sys',
    licenceValue: 'LIC-001',
    providerType: null,
    claimIdentifierSystem: null,
    episodeIdentifierSystem: null,
    invoiceIdentifierSystem: null,
    productionEnabled: false,
    licenceIssuingAuthority: null,
    licenceFacilityName: null,
    licenceValidFrom: null,
    licenceValidUntil: null,
    licenceVerifiedAt: null,
    licenceVerifiedByUserId: null,
    licenceVerificationRef: null,
    ...over,
  }) as NphiesProviderProfile;

function build(row: NphiesProviderProfile, saveError?: unknown) {
  const save = jest.fn(async (p: NphiesProviderProfile) => {
    if (saveError) throw saveError;
    return p;
  });
  const findOne = jest.fn(
    async ({ where }: { where: { id?: string; tenantId?: string } }) =>
      where.id === row.id &&
      (where.tenantId === undefined || where.tenantId === row.tenantId)
        ? row
        : null,
  );
  const record = jest.fn(async () => undefined);
  const svc = new NphiesProviderProfileService(
    {
      save,
      findOne,
      // every branch id used here belongs to the clinic; the cross-tenant refusal is proven on real Postgres
      manager: { query: async () => [{ '?column?': 1 }] },
    } as unknown as Repository<NphiesProviderProfile>,
    { record } as unknown as ActivityAuditService,
  );
  return { svc, row, save, record };
}

const verifyDto = (over: Partial<VerifyLicenceDto> = {}): VerifyLicenceDto => ({
  licenceValue: 'LIC-001',
  issuingAuthority: 'Synthetic Saudi authority',
  facilityName: 'Synthetic Clinic LLC',
  validFrom: '2026-01-01',
  validUntil: '2027-12-31',
  evidenceRef: 'ticket-0001',
  ...over,
});

describe('tenant edit of a provider profile — the licence lock (R-36, Q51)', () => {
  it('REGISTERED or later is locked; DRAFT is not', () => {
    for (const s of [
      'REGISTERED',
      'OBA_CERTIFIED',
      'ACTIVATION_PENDING',
      'ACTIVE',
      'SUSPENDED',
    ])
      expect(LICENCE_LOCKED_STATUSES.has(s)).toBe(true);
    expect(LICENCE_LOCKED_STATUSES.has('DRAFT')).toBe(false);
  });

  it.each([
    ['licenceValue', { licenceValue: 'LIC-999' }],
    ['licenceSystem', { licenceSystem: 'https://example.invalid/other' }],
    ['branchId', { branchId: BRANCH }],
  ])(
    'returns 409 NPHIES_PROFILE_LICENCE_LOCKED for %s on a registered profile and changes nothing',
    async (_n, patch) => {
      const { svc, save, record, row } = build(
        freshProfile({ status: 'REGISTERED' }),
      );
      await expect(
        svc.updateForTenant(TENANT, PROFILE_ID, patch, REVIEWER),
      ).rejects.toMatchObject({
        code: 'CONFLICT',
        publicContext: { reason: 'NPHIES_PROFILE_LICENCE_LOCKED' },
      });
      expect(save).not.toHaveBeenCalled();
      expect(record).not.toHaveBeenCalled();
      expect(row.licenceValue).toBe('LIC-001');
      expect(row.branchId).toBeNull();
    },
  );

  it('still lets a clinic edit the non-licence fields of a registered profile, and audits the field names', async () => {
    const { svc, save, record } = build(freshProfile({ status: 'ACTIVE' }));
    const saved = await svc.updateForTenant(
      TENANT,
      PROFILE_ID,
      { displayName: 'Renamed clinic', licenceValue: 'LIC-001' }, // same licence value is a no-op
      REVIEWER,
    );
    expect(saved.displayName).toBe('Renamed clinic');
    expect(save).toHaveBeenCalledTimes(1);
    expect(record).toHaveBeenCalledWith(
      expect.objectContaining({
        action: NPHIES_PROFILE_AUDIT.UPDATED,
        tenantId: TENANT,
        before: { fields: ['displayName'] },
        after: { fields: ['displayName'] },
      }),
    );
  });

  it('a DRAFT profile can still have its licence and branch corrected', async () => {
    const { svc } = build(freshProfile({ status: 'DRAFT' }));
    const saved = await svc.updateForTenant(
      TENANT,
      PROFILE_ID,
      { licenceValue: 'LIC-002', branchId: BRANCH },
      REVIEWER,
    );
    expect(saved.licenceValue).toBe('LIC-002');
    expect(saved.branchId).toBe(BRANCH);
  });

  it('refuses production_enabled, the status and the verification fields at the clinic API', async () => {
    const { svc, save } = build(freshProfile());
    for (const field of [
      'productionEnabled',
      'status',
      'licenceVerifiedAt',
      'licenceVerifiedByUserId',
      'licenceVerificationRef',
    ]) {
      await expect(
        svc.updateForTenant(
          TENANT,
          PROFILE_ID,
          { [field]: true } as never,
          REVIEWER,
        ),
      ).rejects.toMatchObject({
        code: 'BAD_REQUEST',
        publicContext: { reason: 'NPHIES_FIELD_NOT_WRITABLE' },
      });
    }
    expect(save).not.toHaveBeenCalled();
  });

  it("returns 404 for another tenant's profile", async () => {
    const { svc } = build(freshProfile());
    await expect(
      svc.updateForTenant(
        '22222222-2222-4222-8222-222222222222',
        PROFILE_ID,
        { displayName: 'x' },
        REVIEWER,
      ),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });
});

describe('platform licence verification (OD-07, T046)', () => {
  it('is null by default: a fresh profile has no verification', () => {
    const p = freshProfile();
    expect(p.licenceVerifiedAt).toBeNull();
    expect(p.licenceVerifiedByUserId).toBeNull();
    expect(p.licenceVerificationRef).toBeNull();
  });

  it('records the identifier, authority, facility, dates, timestamp, evidence and reviewer, and audits it', async () => {
    const { svc, record } = build(freshProfile());
    const saved = await svc.verifyLicence(
      PROFILE_ID,
      verifyDto(),
      REVIEWER,
      NOW,
    );
    expect(saved).toMatchObject({
      licenceValue: 'LIC-001',
      licenceIssuingAuthority: 'Synthetic Saudi authority',
      licenceFacilityName: 'Synthetic Clinic LLC',
      licenceValidFrom: '2026-01-01',
      licenceValidUntil: '2027-12-31',
      licenceVerifiedAt: NOW,
      licenceVerifiedByUserId: REVIEWER,
      licenceVerificationRef: 'ticket-0001',
    });
    expect(record).toHaveBeenCalledWith(
      expect.objectContaining({
        action: NPHIES_PROFILE_AUDIT.LICENCE_VERIFIED,
        tenantId: TENANT,
        actorUserId: REVIEWER,
        after: expect.objectContaining({ evidenceRef: 'ticket-0001' }),
      }),
    );
  });

  it.each([
    [
      'an expired licence',
      { validFrom: '2024-01-01', validUntil: '2025-12-31' },
      'EXPIRED',
    ],
    [
      'a licence that is not yet valid',
      { validFrom: '2027-01-01', validUntil: '2027-12-31' },
      'NOT_YET_VALID',
    ],
    [
      'an inverted period',
      { validFrom: '2027-12-31', validUntil: '2026-01-01' },
      'INVALID_PERIOD',
    ],
    [
      'a different licence identifier',
      { licenceValue: 'LIC-OTHER' },
      'LICENCE_ID_MISMATCH',
    ],
  ])('refuses %s and verifies nothing', async (_n, over, detail) => {
    const { svc, save, record, row } = build(freshProfile());
    await expect(
      svc.verifyLicence(PROFILE_ID, verifyDto(over), REVIEWER, NOW),
    ).rejects.toMatchObject({
      code: 'UNPROCESSABLE_ENTITY',
      publicContext: { reason: 'NPHIES_LICENCE_NOT_VERIFIABLE', detail },
    });
    expect(save).not.toHaveBeenCalled();
    expect(record).not.toHaveBeenCalled();
    expect(row.licenceVerifiedAt).toBeNull();
  });

  it('accepts the first and the last valid day', async () => {
    const edge = (day: string) =>
      build(freshProfile()).svc.verifyLicence(
        PROFILE_ID,
        verifyDto({ validFrom: '2026-11-28', validUntil: '2026-11-28' }),
        REVIEWER,
        new Date(`${day}T23:59:00.000Z`),
      );
    await expect(edge('2026-11-28')).resolves.toBeDefined();
    await expect(edge('2026-11-29')).rejects.toMatchObject({
      publicContext: { detail: 'EXPIRED' },
    });
  });

  it('requires every field: the DTO rejects a missing evidence reference, authority or malformed date', async () => {
    const bad = plainToInstance(VerifyLicenceDto, {
      licenceValue: 'LIC-001',
      issuingAuthority: '',
      facilityName: 'x',
      validFrom: '28/11/2026',
      validUntil: '2027-12-31',
    });
    const fields = (await validate(bad)).map((e) => e.property).sort();
    expect(fields).toEqual(['evidenceRef', 'issuingAuthority', 'validFrom']);
    expect(
      await validate(plainToInstance(VerifyLicenceDto, verifyDto())),
    ).toEqual([]);
  });
});

describe('platform licence change (R-36, T046)', () => {
  const verified = () =>
    freshProfile({
      status: 'REGISTERED',
      licenceVerifiedAt: NOW,
      licenceVerifiedByUserId: REVIEWER,
      licenceVerificationRef: 'ticket-0001',
      licenceIssuingAuthority: 'Authority',
      licenceFacilityName: 'Facility',
      licenceValidFrom: '2026-01-01',
      licenceValidUntil: '2027-12-31',
    });
  const dto = (over: Partial<ChangeLicenceDto> = {}): ChangeLicenceDto => ({
    licenceSystem: 'https://example.invalid/sys',
    licenceValue: 'LIC-NEW',
    reason: 'LICENCE_RENEWED',
    evidenceRef: 'ticket-0002',
    ...over,
  });

  it('changes a locked licence, CLEARS the verification, and audits before and after', async () => {
    const { svc, record } = build(verified());
    const saved = await svc.changeLicence(
      PROFILE_ID,
      dto({ branchId: BRANCH }),
      REVIEWER,
    );
    expect(saved).toMatchObject({
      licenceValue: 'LIC-NEW',
      branchId: BRANCH,
      licenceVerifiedAt: null,
      licenceVerifiedByUserId: null,
      licenceVerificationRef: null,
      licenceIssuingAuthority: null,
      licenceFacilityName: null,
      licenceValidFrom: null,
      licenceValidUntil: null,
    });
    expect(record).toHaveBeenCalledWith(
      expect.objectContaining({
        action: NPHIES_PROFILE_AUDIT.LICENCE_CHANGED,
        actorUserId: REVIEWER,
        before: expect.objectContaining({
          licenceValue: 'LIC-001',
          verified: true,
        }),
        after: expect.objectContaining({
          licenceValue: 'LIC-NEW',
          verified: false,
          reason: 'LICENCE_RENEWED',
          evidenceRef: 'ticket-0002',
        }),
      }),
    );
  });

  it('keeps the branch when none is given, and can make a branch profile clinic-level with null', async () => {
    const keep = build(freshProfile({ status: 'ACTIVE', branchId: BRANCH }));
    expect(
      (await keep.svc.changeLicence(PROFILE_ID, dto(), REVIEWER)).branchId,
    ).toBe(BRANCH);
    const clear = build(freshProfile({ status: 'ACTIVE', branchId: BRANCH }));
    expect(
      (
        await clear.svc.changeLicence(
          PROFILE_ID,
          dto({ branchId: null }),
          REVIEWER,
        )
      ).branchId,
    ).toBeNull();
  });

  it('turns a duplicate licence into a 409 and an unknown branch into a 400, auditing neither', async () => {
    const dup = build(
      verified(),
      Object.assign(new Error('dup'), { code: '23505' }),
    );
    await expect(
      dup.svc.changeLicence(PROFILE_ID, dto(), REVIEWER),
    ).rejects.toMatchObject({
      code: 'CONFLICT',
    });
    expect(dup.record).not.toHaveBeenCalled();
    const fk = build(
      verified(),
      Object.assign(new Error('fk'), { code: '23503' }),
    );
    await expect(
      fk.svc.changeLicence(PROFILE_ID, dto({ branchId: BRANCH }), REVIEWER),
    ).rejects.toMatchObject({
      code: 'BAD_REQUEST',
    });
  });

  it('requires a reason and an evidence reference', async () => {
    const bad = plainToInstance(ChangeLicenceDto, {
      licenceSystem: 's',
      licenceValue: 'v',
      reason: '',
    });
    expect((await validate(bad)).map((e) => e.property).sort()).toEqual([
      'evidenceRef',
      'reason',
    ]);
  });
});

describe('PlatformNphiesController access (OD-02, T046)', () => {
  const guard = new RolesGuard(new Reflector());
  const ctx = (roles: string[]) =>
    ({
      getHandler: () => PlatformNphiesController.prototype.verifyLicence,
      getClass: () => PlatformNphiesController,
      switchToHttp: () => ({
        getRequest: () => ({ user: { id: 'u', roles } }),
      }),
    }) as unknown as ExecutionContext;

  it('lets only super_admin in; platform_support and every clinic role are refused', () => {
    expect(guard.canActivate(ctx([ROLE.SUPER_ADMIN]))).toBe(true);
    for (const role of [
      ROLE.PLATFORM_SUPPORT,
      ROLE.PLATFORM_SALES,
      ROLE.OWNER,
      ROLE.BRANCH_MANAGER,
      ROLE.RECEPTIONIST,
      ROLE.DOCTOR,
      ROLE.NURSE,
    ]) {
      expect(() => guard.canActivate(ctx([role]))).toThrow();
    }
  });

  it('refuses a request with no authenticated user', () => {
    const noUser = {
      getHandler: () => PlatformNphiesController.prototype.changeLicence,
      getClass: () => PlatformNphiesController,
      switchToHttp: () => ({ getRequest: () => ({}) }),
    } as unknown as ExecutionContext;
    expect(() => guard.canActivate(noUser)).toThrow();
  });
});
