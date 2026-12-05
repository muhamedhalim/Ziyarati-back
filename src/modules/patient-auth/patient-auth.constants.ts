import { relaxedLimit } from '../auth/auth-abuse.constants';

/**
 * Spec 022 — patient session constants (contracts/patient-auth.md).
 */
export const PATIENT_COOKIE = {
  ACCESS: 'zb_pat',
  REFRESH: 'zb_pat_rt',
  CSRF: 'zb_pat_csrf',
} as const;

/** `zb_pat` is sent to the API only; `zb_pat_rt` only to the patient-auth endpoints. */
export const PATIENT_COOKIE_PATH = {
  ACCESS: '/api/v1',
  REFRESH: '/api/v1/patient-auth',
  CSRF: '/',
} as const;

export const PATIENT_ACCESS_TTL_SECONDS = 15 * 60;
export const PATIENT_REFRESH_TTL_SECONDS = 30 * 24 * 60 * 60;

export const PATIENT_TOKEN_TYPE = 'patient_access';
export const PATIENT_TOKEN_AUDIENCE = 'ziyarabooking';

export type PatientRotatableSecret =
  | 'PATIENT_JWT_ACCESS_SECRET'
  | 'PATIENT_JWT_REFRESH_SECRET';

export const PATIENT_SESSION_EVENT = {
  CREATED: 'patient.session.created',
  ROTATED: 'patient.session.rotated',
  REUSE_DETECTED: 'patient.session.reuse_detected',
  REVOKED: 'patient.session.revoked',
} as const;

/** What a verified patient request carries on `request.patient` (never `request.user`). */
export interface PatientPrincipal {
  id: string;
  /** Session id = the refresh-token family id. */
  sid: string;
}

export type PatientRequest = { patient?: PatientPrincipal };

/**
 * Route throttles (contracts/patient-auth.md), per client, on top of the OTP service's own
 * Valkey limits. Relaxed under NODE_ENV=test like every auth throttle (`relaxedLimit`).
 */
export const PATIENT_OTP_REQUEST_THROTTLE = {
  default: { limit: relaxedLimit(10), ttl: 60_000 },
};
export const PATIENT_OTP_VERIFY_THROTTLE = {
  default: { limit: relaxedLimit(20), ttl: 60_000 },
};
export const PATIENT_REFRESH_THROTTLE = {
  default: { limit: relaxedLimit(60), ttl: 60_000 },
};
