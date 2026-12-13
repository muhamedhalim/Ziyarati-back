import type { EntityManager } from 'typeorm';

import { AppError, ErrorCode } from '../../common/errors';
import type { BranchScope } from '../../core/branch-scope/branch-scope.service';
import {
  isTrackedAt,
  readFinanceSettings,
} from '../finance-periods/finance-settings';
import {
  loadAccount,
  type TreasuryAccountRef,
} from '../treasury/treasury-accounts';
import { resolveChosenAccount } from '../treasury/treasury-hooks';

/**
 * The account a counter refund was told to leave from, checked before anything
 * is written: this clinic's, a bank account or cash box, open, in the payment's
 * currency and usable from the caller's branches. The row is share-locked so it
 * cannot be archived while the refund is being recorded.
 *
 * Refused outright when treasury is not tracking: no movement would be written,
 * so the refund would claim an account it never debited.
 */
export async function resolveRefundAccount(
  m: EntityManager,
  tenantId: string,
  accountId: string,
  currency: string,
  scope: BranchScope | undefined,
): Promise<TreasuryAccountRef> {
  const settings = await readFinanceSettings(m, tenantId);
  if (!isTrackedAt(settings.treasuryTrackingStartedAt, new Date())) {
    throw new AppError(ErrorCode.INVALID_STATE, {
      message: 'Treasury tracking has not started for this clinic',
      publicContext: { reason: 'REFUND_ACCOUNT_NOT_TRACKED' },
    });
  }
  await loadAccount(m, tenantId, accountId, 'share');
  const account = await resolveChosenAccount(m, tenantId, accountId, currency, [
    'BANK',
    'CASH_BOX',
  ]);
  // A branchless (clinic-wide) bank account serves every branch; anything
  // attached to a branch serves only those who work there.
  if (
    scope?.branchIds &&
    account.branchId &&
    !scope.branchIds.includes(account.branchId)
  ) {
    throw new AppError(ErrorCode.NOT_FOUND, { message: 'Account not found' });
  }
  return account;
}
