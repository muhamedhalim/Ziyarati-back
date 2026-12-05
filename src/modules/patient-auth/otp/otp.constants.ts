/**
 * Spec 022 — patient phone OTP (contracts/patient-auth.md, data-model.md §10). Every number the
 * OTP flow depends on lives here.
 */
export const OTP_CODE_LENGTH = 6;
/** Challenge lifetime in Valkey. */
export const OTP_TTL_SECONDS = 300;
/** Minimum gap between two codes for the same number and purpose. */
export const OTP_RESEND_COOLDOWN_SECONDS = 60;
/** Wrong codes allowed per challenge before it locks. */
export const OTP_MAX_ATTEMPTS = 5;

/** Per-number sends: 3 per 10 minutes and 10 per 24 hours. */
export const OTP_SEND_PHONE_LIMIT = { limit: 3, windowSeconds: 600 } as const;
export const OTP_SEND_PHONE_DAILY_LIMIT = {
  limit: 10,
  windowSeconds: 86_400,
} as const;
/** Per client address: 10 sends and 30 verifications per 10 minutes. */
export const OTP_SEND_CLIENT_LIMIT = { limit: 10, windowSeconds: 600 } as const;
export const OTP_VERIFY_CLIENT_LIMIT = {
  limit: 30,
  windowSeconds: 600,
} as const;
/** Platform-wide sends per hour: PATIENT_OTP_GLOBAL_HOURLY_MAX. Warn once at this share. */
export const OTP_GLOBAL_WINDOW_SECONDS = 3600;
export const OTP_GLOBAL_WARN_RATIO = 0.8;

export const OTP_PURPOSES = [
  'LOGIN',
  'PHONE_CHANGE_OLD',
  'PHONE_CHANGE_NEW',
] as const;
export type OtpPurpose = (typeof OTP_PURPOSES)[number];

/** Key namespace (after cacheKeyPrefix()). */
export const OTP_KEY = {
  challenge: (challengeId: string) => `patient:otp:c:${challengeId}`,
  cooldown: (purpose: OtpPurpose, phoneDigest: string) =>
    `patient:otp:cool:${purpose}:${phoneDigest}`,
  /** Phone-change progress (T026), keyed by a SHA-256 of the change token. */
  phoneChange: (tokenDigest: string) => `patient:phonechg:${tokenDigest}`,
} as const;

/** How long a phone change may take after the old number is verified. */
export const PHONE_CHANGE_TTL_SECONDS = 600;

/** Structured log events (closed set; mirrored by the CloudWatch metric filters, task T015). */
export const OTP_EVENT = {
  REQUESTED: 'patient.otp.requested',
  SENT: 'patient.otp.sent',
  SEND_FAILED: 'patient.otp.send_failed',
  VERIFIED: 'patient.otp.verified',
  VERIFY_FAILED: 'patient.otp.verify_failed',
  LOCKED: 'patient.otp.locked',
  RATE_LIMITED: 'patient.otp.rate_limited',
  GLOBAL_BUDGET_WARNING: 'patient.otp.global_budget_warning',
} as const;
