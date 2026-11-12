import { SubscriptionStatus as S } from '../../entities/enums';
import {
  ADMIN_ACTION_REFUSAL,
  allowedAdminActions,
  type AdminSubscriptionAction,
} from './admin-subscription-actions';

const ok = { tenantApproved: true, tenantActive: true };
const NONE = {
  assign: false,
  changePlan: false,
  renew: false,
  cancel: false,
  suspend: false,
  unsuspend: false,
  extendTrial: false,
};

describe('allowedAdminActions (SUB-07) — one table for the console and the server', () => {
  it('a clinic with no subscription can be assigned a plan or given more trial, and nothing else', () => {
    expect(allowedAdminActions({ ...ok, live: null })).toEqual({
      ...NONE,
      assign: true,
      extendTrial: true,
    });
  });

  it('never sells to, or extends the trial of, a clinic that is not approved and active', () => {
    expect(
      allowedAdminActions({
        tenantApproved: false,
        tenantActive: true,
        live: null,
      }),
    ).toEqual(NONE);
    expect(
      allowedAdminActions({
        tenantApproved: true,
        tenantActive: false,
        live: null,
      }),
    ).toEqual(NONE);
  });

  it.each<[S, Partial<typeof NONE>]>([
    [S.ACTIVE, { changePlan: true, renew: true, cancel: true, suspend: true }],
    [
      S.PAST_DUE,
      { changePlan: true, renew: true, cancel: true, suspend: true },
    ],
    // Past grace: only a renewal (or an end) gets it out — a plan switch would hide the lapse.
    [S.GRACE_EXPIRED, { renew: true, cancel: true, suspend: true }],
    // Unpaid: renewing = "the money arrived elsewhere"; a suspension of something never paid is meaningless.
    [S.PENDING_PAYMENT, { renew: true, cancel: true }],
    // A suspended subscription can only be lifted or ended.
    [S.SUSPENDED, { cancel: true, unsuspend: true }],
    // A legacy plan trial is replaced by assigning a plan, not renewed.
    [S.TRIAL, { cancel: true }],
  ])(
    'a live %s subscription allows exactly the right actions',
    (status, expected) => {
      expect(allowedAdminActions({ ...ok, live: { status } })).toEqual({
        ...NONE,
        ...expected,
      });
    },
  );

  it('a clinic with ANY live subscription cannot have its trial extended or a plan assigned', () => {
    for (const status of [
      S.ACTIVE,
      S.PAST_DUE,
      S.GRACE_EXPIRED,
      S.PENDING_PAYMENT,
      S.SUSPENDED,
      S.TRIAL,
    ]) {
      const a = allowedAdminActions({ ...ok, live: { status } });
      expect(a.extendTrial).toBe(false);
      expect(a.assign).toBe(false);
    }
  });

  it('every action has a refusal message, so a 409 never carries a blank', () => {
    const actions = Object.keys(NONE) as AdminSubscriptionAction[];
    for (const action of actions) {
      expect(ADMIN_ACTION_REFUSAL[action]).toEqual(expect.any(String));
      expect(ADMIN_ACTION_REFUSAL[action].length).toBeGreaterThan(10);
    }
  });
});
