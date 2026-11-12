import { SubscriptionStatus } from '../../entities/enums';

/**
 * What a super admin may do to a clinic's subscription RIGHT NOW (subscription
 * audit 2026-11-11, SUB-07). Pure: the admin service enforces exactly this
 * table before it writes, and the overview endpoint returns it, so the buttons
 * the console shows and the refusals the server gives cannot disagree.
 *
 * Statuses are the STORED column — a row whose term ended for good is closed
 * (and so no longer "live") by the service before these rules are asked.
 */
export type AdminSubscriptionAction =
  | 'assign'
  | 'changePlan'
  | 'renew'
  | 'cancel'
  | 'suspend'
  | 'unsuspend'
  | 'extendTrial';

export type AdminSubscriptionActions = Record<AdminSubscriptionAction, boolean>;

export interface AdminActionsInput {
  /** The clinic is APPROVED — nothing is sold to one the platform has not approved. */
  tenantApproved: boolean;
  tenantActive: boolean;
  /** The clinic's live (non-cancelled, not ended-for-good) subscription, if any. */
  live: { status: SubscriptionStatus } | null;
}

const S = SubscriptionStatus;

/** Plan switches are for a subscription that is running (or merely overdue). */
const CHANGE_PLAN_FROM: ReadonlySet<SubscriptionStatus> = new Set([
  S.ACTIVE,
  S.PAST_DUE,
]);

/**
 * A term can be extended/restarted from every state the clinic could otherwise
 * pay its way out of — including one waiting for a payment that was made
 * outside the system. NOT a suspended one (lift that first) and NOT a legacy
 * plan TRIAL (a trial is not renewed — assign a plan instead).
 */
const RENEW_FROM: ReadonlySet<SubscriptionStatus> = new Set([
  S.ACTIVE,
  S.PAST_DUE,
  S.GRACE_EXPIRED,
  S.PENDING_PAYMENT,
]);

const SUSPEND_FROM: ReadonlySet<SubscriptionStatus> = new Set([
  S.ACTIVE,
  S.PAST_DUE,
  S.GRACE_EXPIRED,
]);

export function allowedAdminActions(
  input: AdminActionsInput,
): AdminSubscriptionActions {
  const eligible = input.tenantApproved && input.tenantActive;
  const status = input.live?.status ?? null;
  return {
    assign: eligible && status === null,
    changePlan: status !== null && CHANGE_PLAN_FROM.has(status),
    renew: status !== null && RENEW_FROM.has(status),
    cancel: status !== null,
    suspend: status !== null && SUSPEND_FROM.has(status),
    unsuspend: status === S.SUSPENDED,
    // A trial is the clinic's free time BEFORE it has a subscription: with one
    // (even unpaid) the window would shadow the plan's limits (SUB-13).
    extendTrial: eligible && status === null,
  };
}

/** The 409 text for a refused action — one wording for the API and the console. */
export const ADMIN_ACTION_REFUSAL: Record<AdminSubscriptionAction, string> = {
  assign:
    'This clinic already has a subscription — change its plan or renew it instead.',
  changePlan:
    'The plan can only be changed on a running or overdue subscription — renew it first.',
  renew:
    'This subscription cannot be renewed in its current state (lift a suspension first; a trial is replaced by assigning a plan).',
  cancel: 'This clinic has no subscription to cancel.',
  suspend: 'Only an active, overdue or lapsed subscription can be suspended.',
  unsuspend: 'This subscription is not suspended.',
  extendTrial:
    'The trial can only be extended for an approved clinic that has no subscription.',
};
