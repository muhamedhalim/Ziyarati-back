import { HttpStatus } from '@nestjs/common';

import { AppError, ErrorCode } from '../../common/errors';

/**
 * Stable machine-readable reasons of the NPHIES module (spec 020, contracts/internal-rest-api.md).
 * They travel in `publicContext.reason` of the existing error envelope (Principle XXI), the same way
 * the invoice refusals do. A reason never carries a secret, a payload or an NPHIES response body.
 */
export const NPHIES_REASON = {
  PROFILE_NOT_FOUND: 'NPHIES_PROFILE_NOT_FOUND',
  PROFILE_LICENCE_LOCKED: 'NPHIES_PROFILE_LICENCE_LOCKED',
  BRANCH_MISMATCH: 'NPHIES_BRANCH_MISMATCH',
  LICENCE_NOT_VERIFIABLE: 'NPHIES_LICENCE_NOT_VERIFIABLE',
  PRACTITIONER_NOT_FOUND: 'NPHIES_PRACTITIONER_NOT_FOUND',
  PAYER_NOT_FOUND: 'NPHIES_PAYER_NOT_FOUND',
  PAYER_LINK_UNKNOWN: 'NPHIES_PAYER_LINK_UNKNOWN',
  CODE_NOT_IMPORTED: 'NPHIES_CODE_NOT_IMPORTED',
  CODE_LIST_INVALID: 'NPHIES_CODE_LIST_INVALID',
  REGISTRY_READ_ONLY: 'NPHIES_REGISTRY_READ_ONLY',
  FIELD_NOT_WRITABLE: 'NPHIES_FIELD_NOT_WRITABLE',
  CREDENTIAL_INVALID: 'NPHIES_CREDENTIAL_INVALID',
  CREDENTIAL_KEY_MISMATCH: 'NPHIES_CREDENTIAL_KEY_MISMATCH',
  CREDENTIAL_EXPIRED: 'NPHIES_CREDENTIAL_EXPIRED',
  CREDENTIAL_NOT_FOUND: 'NPHIES_CREDENTIAL_NOT_FOUND',
  CREDENTIAL_STATE: 'NPHIES_CREDENTIAL_STATE',
  CREDENTIAL_NOT_APPLICABLE: 'NPHIES_CREDENTIAL_NOT_APPLICABLE',
  MESSAGE_NOT_FOUND: 'NPHIES_MESSAGE_NOT_FOUND',
  MESSAGE_STATE: 'NPHIES_MESSAGE_STATE',
  SUBJECT_NOT_SETTLED: 'NPHIES_SUBJECT_NOT_SETTLED',
  CUSTOMER_NOT_FOUND: 'NPHIES_CUSTOMER_NOT_FOUND',
  COVERAGE_NOT_FOUND: 'NPHIES_COVERAGE_NOT_FOUND',
  COVERAGE_INVALID: 'NPHIES_COVERAGE_INVALID',
  ELIGIBILITY_NOT_FOUND: 'NPHIES_ELIGIBILITY_NOT_FOUND',
  ELIGIBILITY_INVALID: 'NPHIES_ELIGIBILITY_INVALID',
  ELIGIBILITY_STATE: 'NPHIES_ELIGIBILITY_STATE',
  AUTHORIZATION_NOT_FOUND: 'NPHIES_AUTHORIZATION_NOT_FOUND',
  AUTHORIZATION_INVALID: 'NPHIES_AUTHORIZATION_INVALID',
  AUTHORIZATION_STATE: 'NPHIES_AUTHORIZATION_STATE',
  CLAIM_NOT_FOUND: 'NPHIES_CLAIM_NOT_FOUND',
  CLAIM_INVALID: 'NPHIES_CLAIM_INVALID',
  CLAIM_STATE: 'NPHIES_CLAIM_STATE',
  /** Decision D-PS-01 (OD-05, T122): an insured-visit claim is refused outside the simulator before G-LXXXI. */
  CLAIM_PATIENT_SHARE_GATE: 'NPHIES_CLAIM_PATIENT_SHARE_GATE',
} as const;

export type NphiesReason = (typeof NPHIES_REASON)[keyof typeof NPHIES_REASON];

/** A business refusal with a stable reason. `message` is client-safe. */
export function nphiesError(
  code: ErrorCode,
  reason: NphiesReason,
  message: string,
  extra: Record<string, unknown> = {},
  status?: HttpStatus,
): AppError {
  return new AppError(code, {
    message,
    status,
    publicContext: { reason, ...extra },
  });
}

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** True for a canonical UUID. A malformed id is treated as "not found", never passed to the database. */
export function isUuid(value: unknown): value is string {
  return typeof value === 'string' && UUID_RE.test(value);
}
