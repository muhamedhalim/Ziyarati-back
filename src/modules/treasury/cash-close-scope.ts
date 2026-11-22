import type {
  BranchScope,
  BranchScopeService,
} from '../../core/branch-scope/branch-scope.service';
import { PERMISSION } from '../../rbac/rbac.constants';
import type { AuthenticatedUser } from '../auth/interfaces/authenticated-user.interface';

/**
 * Which branches' cash boxes a caller may see and close (spec 018, contracts/api.md §4,
 * OD-6): the Owner and Manager (who hold `treasury.manage` / `treasury.adjust.approve`)
 * see every branch; everyone else who may submit a close — the Branch manager and the
 * Receptionist — is confined to the branches they are assigned to. A Receptionist is not
 * "branch-restricted" for the rest of the platform, so the assignment is read directly
 * (the same membership read the expense limit uses). A caller assigned to no branch
 * sees nothing.
 */
export async function resolveCashCloseScope(
  branchScope: BranchScopeService,
  tenantId: string,
  user: Pick<AuthenticatedUser, 'id' | 'permissions' | 'roles'>,
): Promise<BranchScope> {
  const wide =
    user.permissions.includes(PERMISSION.TREASURY_MANAGE) ||
    user.permissions.includes(PERMISSION.TREASURY_ADJUST_APPROVE);
  if (wide) return branchScope.resolve(tenantId, user);
  return {
    branchIds: await branchScope.getMembershipBranchIds(tenantId, user.id),
  };
}
