import { BranchScopeService } from '../../core/branch-scope/branch-scope.service';
import { PERMISSION } from '../../rbac/rbac.constants';
import {
  NphiesBranchScopeService,
  type NphiesBranchTable,
} from './nphies-branch-scope.service';

/**
 * Branch narrowing for NPHIES records (spec 020, T198, MT-CHK007). The decision is `BranchScopeService`'s; this spec proves
 * the NPHIES layer applies it to every table that carries a `branchId`, and that a tenant-wide role is never narrowed.
 */
const TENANT = 'tenant-1';
const OWN = 'branch-own';
const OTHER = 'branch-other';

const restricted = {
  id: 'u1',
  permissions: [PERMISSION.NPHIES_READ, PERMISSION.BRANCHES_UPDATE_OWN],
} as never;
const tenantWide = {
  id: 'u2',
  permissions: [PERMISSION.NPHIES_READ, PERMISSION.BRANCHES_UPDATE],
} as never;

function make(rows: Array<{ branchId: string | null }>) {
  const query = jest.fn(async () => rows);
  const branchScope = new BranchScopeService(
    {} as never,
    {} as never,
    {} as never,
  );
  // the membership lookup is BranchScopeService's own concern: here the principal is assigned to OWN only
  jest.spyOn(branchScope, 'getMembershipBranchIds').mockResolvedValue([OWN]);
  const svc = new NphiesBranchScopeService({ query } as never, branchScope);
  return { svc, query };
}

const TABLES: NphiesBranchTable[] = [
  'nphies_claims',
  'nphies_authorizations',
  'nphies_eligibility_checks',
];

describe('NphiesBranchScopeService (T198)', () => {
  describe.each(TABLES)('%s', (table) => {
    it('allows a record of the principal’s own branch', async () => {
      const { svc } = make([{ branchId: OWN }]);
      await expect(
        svc.assertRecordInScope(table, TENANT, 'id-1', restricted),
      ).resolves.toBeUndefined();
    });

    it('answers 404 for a record of another branch', async () => {
      const { svc } = make([{ branchId: OTHER }]);
      await expect(
        svc.assertRecordInScope(table, TENANT, 'id-1', restricted),
      ).rejects.toMatchObject({
        publicContext: { reason: expect.stringMatching(/_NOT_FOUND$/) },
      });
    });

    it('answers 404 for a record with no branch (fail closed) and for a missing record', async () => {
      await expect(
        make([{ branchId: null }]).svc.assertRecordInScope(
          table,
          TENANT,
          'id-1',
          restricted,
        ),
      ).rejects.toBeDefined();
      await expect(
        make([]).svc.assertRecordInScope(table, TENANT, 'id-1', restricted),
      ).rejects.toBeDefined();
    });

    it('never narrows a tenant-wide role and does not even query', async () => {
      const { svc, query } = make([{ branchId: OTHER }]);
      await expect(
        svc.assertRecordInScope(table, TENANT, 'id-1', tenantWide),
      ).resolves.toBeUndefined();
      expect(query).not.toHaveBeenCalled();
    });
  });

  it('the list narrowing is the principal’s branches, or null for a tenant-wide role', async () => {
    const { svc } = make([]);
    expect(await svc.listBranchIds(TENANT, restricted)).toEqual([OWN]);
    expect(await svc.listBranchIds(TENANT, tenantWide)).toBeNull();
  });

  it('an appointment of another branch is refused as not found when creating from it', async () => {
    await expect(
      make([{ branchId: OTHER }]).svc.assertAppointmentInScope(
        TENANT,
        'appt-1',
        restricted,
      ),
    ).rejects.toBeDefined();
    await expect(
      make([{ branchId: OWN }]).svc.assertAppointmentInScope(
        TENANT,
        'appt-1',
        restricted,
      ),
    ).resolves.toBeUndefined();
  });
});
