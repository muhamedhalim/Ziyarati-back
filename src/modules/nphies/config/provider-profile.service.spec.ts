import type { Repository } from 'typeorm';

import type { ActivityAuditService } from '../../activity-log/activity-audit.service';

import { NphiesProviderProfile } from '../../../entities/Nphies/NphiesProviderProfile';
import {
  assertClaimBranchConsistency,
  NphiesProviderProfileService,
} from './provider-profile.service';

const TENANT = '11111111-1111-4111-8111-111111111111';
const BRANCH_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const BRANCH_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

const fakeAudit = () =>
  ({
    record: jest.fn(async () => undefined),
  }) as unknown as ActivityAuditService;

const profile = (over: Partial<NphiesProviderProfile> = {}) =>
  ({
    id: 'p1',
    tenantId: TENANT,
    environment: 'simulated',
    branchId: null,
    ...over,
  }) as NphiesProviderProfile;

function repoReturning(rows: NphiesProviderProfile[]) {
  const findOne = jest.fn(
    async ({ where }: { where: Record<string, unknown> }) =>
      rows.find((r) =>
        Object.entries(where).every(([k, v]) => {
          const value = (r as unknown as Record<string, unknown>)[k];
          // typeorm's IsNull() is an object with _type 'isNull'
          if (
            v &&
            typeof v === 'object' &&
            (v as { _type?: string })._type === 'isNull'
          )
            return value === null;
          return value === v;
        }),
      ) ?? null,
  );
  return { findOne } as unknown as Repository<NphiesProviderProfile> & {
    findOne: jest.Mock;
  };
}

describe('NphiesProviderProfileService.resolveForBranch (spec 020, T045)', () => {
  it('prefers the branch-level profile over the clinic-level one', async () => {
    const clinic = profile({ id: 'clinic' });
    const branch = profile({ id: 'branch', branchId: BRANCH_A });
    const svc = new NphiesProviderProfileService(
      repoReturning([clinic, branch]),
      fakeAudit(),
    );
    expect((await svc.resolveForBranch(TENANT, 'simulated', BRANCH_A)).id).toBe(
      'branch',
    );
  });

  it('falls back to the clinic-level profile when the branch has none', async () => {
    const clinic = profile({ id: 'clinic' });
    const svc = new NphiesProviderProfileService(
      repoReturning([clinic]),
      fakeAudit(),
    );
    expect((await svc.resolveForBranch(TENANT, 'simulated', BRANCH_B)).id).toBe(
      'clinic',
    );
    expect((await svc.resolveForBranch(TENANT, 'simulated', null)).id).toBe(
      'clinic',
    );
  });

  it('refuses with a stable reason when no profile applies, and never crosses environments', async () => {
    const svc = new NphiesProviderProfileService(
      repoReturning([profile({ environment: 'oba' })]),
      fakeAudit(),
    );
    await expect(
      svc.resolveForBranch(TENANT, 'simulated', BRANCH_A),
    ).rejects.toMatchObject({
      code: 'NOT_FOUND',
      publicContext: { reason: 'NPHIES_PROFILE_NOT_FOUND' },
    });
  });

  it('scopes every lookup to the tenant it was given', async () => {
    const repo = repoReturning([profile()]);
    const svc = new NphiesProviderProfileService(repo, fakeAudit());
    await svc.resolveForBranch(TENANT, 'simulated', BRANCH_A);
    for (const call of repo.findOne.mock.calls)
      expect(call[0].where.tenantId).toBe(TENANT);
    await expect(
      svc.getForTenant('22222222-2222-4222-8222-222222222222', 'p1'),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });
});

describe('assertClaimBranchConsistency (spec 020, T045)', () => {
  const ok = (p: Partial<NphiesProviderProfile>, appt: string, claim: string) =>
    assertClaimBranchConsistency({
      appointmentBranchId: appt,
      claimBranchId: claim,
      profile: profile(p),
    });

  it('passes when claim = appointment = profile branch', () => {
    expect(() => ok({ branchId: BRANCH_A }, BRANCH_A, BRANCH_A)).not.toThrow();
  });

  it('passes for a clinic-level profile, which imposes no branch of its own', () => {
    expect(() => ok({ branchId: null }, BRANCH_B, BRANCH_B)).not.toThrow();
  });

  it('refuses a claim whose branch differs from the appointment', () => {
    expect(() => ok({ branchId: null }, BRANCH_A, BRANCH_B)).toThrow(
      expect.objectContaining({
        publicContext: expect.objectContaining({
          reason: 'NPHIES_BRANCH_MISMATCH',
        }),
      }),
    );
  });

  it('refuses a branch-level profile of a different branch', () => {
    expect(() => ok({ branchId: BRANCH_B }, BRANCH_A, BRANCH_A)).toThrow(
      expect.objectContaining({
        publicContext: expect.objectContaining({
          reason: 'NPHIES_BRANCH_MISMATCH',
          detail: 'PROFILE_BRANCH_DIFFERS_FROM_APPOINTMENT',
        }),
      }),
    );
  });

  it('treats a missing branch as a mismatch, never as a pass', () => {
    for (const [appt, claim] of [
      [null, BRANCH_A],
      [BRANCH_A, null],
      [undefined, undefined],
    ] as const) {
      expect(() =>
        assertClaimBranchConsistency({
          appointmentBranchId: appt,
          claimBranchId: claim,
          profile: profile(),
        }),
      ).toThrow(
        expect.objectContaining({
          publicContext: expect.objectContaining({ detail: 'BRANCH_MISSING' }),
        }),
      );
    }
  });
});
