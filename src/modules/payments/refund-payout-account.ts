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

/** Where counter money of a method is kept: cash in a cash box, card and bank transfer in a bank account. */
export const accountKindForMethod = (
  method: string | null | undefined,
): 'CASH_BOX' | 'BANK' => (method === 'cash' ? 'CASH_BOX' : 'BANK');

/**
 * The account ONE counter leg of a by-service invoice refund leaves from. The
 * refund form names a single account, but a split-paid invoice has cash legs and
 * card / bank-transfer legs, and the money of each goes back the way it came:
 *
 *  - the named account is used for every leg whose method it fits (a cash box
 *    for cash, a bank account for card and bank transfer);
 *  - any other leg leaves the account its payment was collected into (its
 *    `payment:{id}:collect` movement), so card money is never taken out of a
 *    cash drawer and cash handed back over the counter is never booked against
 *    the bank: the Daily cash close's "cash out" stays the drawer's real outflow;
 *  - with no collect movement (a payment taken before treasury tracking) the
 *    named account is kept, as before.
 *
 * The named account is validated FIRST, exactly as for a single refund (this
 * clinic's, a bank or cash box, open, in the currency, in the caller's branches):
 * an account the caller may not use is refused, never silently replaced.
 *
 * Returns undefined when no account was named; the admission then refuses the
 * refund (REFUND_ACCOUNT_REQUIRED), as for any counter refund.
 */
export async function counterLegRefundAccountId(
  m: EntityManager,
  tenantId: string,
  leg: { paymentId: string; method: string | null },
  chosenAccountId: string | null | undefined,
  ctx: { currency: string; scope: BranchScope | undefined },
): Promise<string | undefined> {
  if (!chosenAccountId) return undefined;
  const chosen = await resolveRefundAccount(
    m,
    tenantId,
    chosenAccountId,
    ctx.currency,
    ctx.scope,
  );
  if (chosen.kind === accountKindForMethod(leg.method)) return chosen.id;
  const [original] = (await m.query(
    `SELECT mv."accountId"
       FROM "treasury_movements" mv
       JOIN "treasury_accounts" a ON a."id" = mv."accountId"
      WHERE mv."tenantId" = $1 AND mv."source_key" = $2
        AND a."archived_at" IS NULL AND a."kind" = $3`,
    [
      tenantId,
      `payment:${leg.paymentId}:collect`,
      accountKindForMethod(leg.method),
    ],
  )) as Array<{ accountId: string }>;
  return original?.accountId ?? chosen.id;
}
