import { relaxedLimit } from '../auth/auth-abuse.constants';

/**
 * Spec 022 — `/patient/*` portal throttles (contracts/patient-portal-api.md: 120/min unless
 * stated). Changes to an appointment get a tighter ceiling, like the signed-link confirm routes.
 * Relaxed under NODE_ENV=test like every auth throttle.
 */
export const PATIENT_PORTAL_READ_THROTTLE = {
  default: { limit: relaxedLimit(120), ttl: 60_000 },
};

export const PATIENT_PORTAL_CHANGE_THROTTLE = {
  default: { limit: relaxedLimit(20), ttl: 60_000 },
};

/** contracts/reviews.md — writing a review: 10/min (and 5 per patient per 24 h, in the service). */
export const PATIENT_REVIEW_SUBMIT_THROTTLE = {
  default: { limit: relaxedLimit(10), ttl: 60_000 },
};
