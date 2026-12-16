import { testAwareLimit } from '../../common/throttler/test-aware-limit';

/**
 * Per-user ceiling for the owner's trial-feedback submission
 * (`PUT /subscriptions/trial-feedback`). One answer per trial is all a clinic
 * ever needs, so 10/min leaves room for corrections and nothing for a loop.
 * Lifted under `NODE_ENV=test` like the other per-route ceilings, so suites can
 * exercise the route freely.
 */
export const TRIAL_FEEDBACK_LIMIT = 10;

export const TRIAL_FEEDBACK_THROTTLE = {
  default: {
    limit: testAwareLimit(TRIAL_FEEDBACK_LIMIT),
    ttl: 60_000,
  },
};
