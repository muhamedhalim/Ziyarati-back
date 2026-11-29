import {
  AuthorizationStatus,
  DeriveFacts,
  DisplayState,
  deriveAuthorizationStatus,
  displayStateOf,
} from '../authorization/authorization-status';

/**
 * The business status of a claim (spec 020, tasks T121, T124, T125; data-model S3 revision 2). The submission lifecycle
 * (message state, adjudication, information request, cancel) is the SAME pure derivation as a prior authorization, so one
 * function decides both and a claim can never drift from the evidence:
 *
 *   DRAFT -> SUBMITTED -> PENDING_AT_PAYER | PARTIALLY_PROCESSED | ADJUDICATED | INFO_REQUESTED | ERROR
 *                      -> OUTCOME_UNKNOWN -> STALLED -> CANCELLED (only from a parsed cancel Task that completed)
 *
 * `NULLIFIED` and the payment states (`PAYMENT_ADVISED`, `PARTIALLY_SETTLED`, `SETTLED`) belong to task T127 and
 * Phase 6: this derivation never produces them, and `refresh` never overwrites them.
 */
export type ClaimStatus = AuthorizationStatus;

export type ClaimDeriveFacts = DeriveFacts;

/** Persisted statuses a refresh must never touch (final, or owned by a later phase). */
export const CLAIM_FINAL_OR_LATER_STATES: readonly string[] = [
  'DRAFT',
  'CANCELLED',
  'NULLIFIED',
  'PAYMENT_ADVISED',
  'PARTIALLY_SETTLED',
  'SETTLED',
];

export const deriveClaimStatus = (f: ClaimDeriveFacts): ClaimStatus =>
  deriveAuthorizationStatus(f);

export type ClaimDisplayState = DisplayState | 'PENDING_LARGE_CLAIM';

/**
 * What the screen says. Approved / Partially approved / Rejected come only from `adjudication_decision`. A response
 * tagged "large claim" (V2.7 §3.5) is `PENDING_LARGE_CLAIM`: validation and the outcome arrive later by poll, and it is
 * never shown as accepted (T124, Q38).
 */
export function claimDisplayState(
  status: ClaimStatus,
  decision: string | null,
  largeClaim: boolean,
): ClaimDisplayState {
  if (largeClaim && status === 'PENDING_AT_PAYER') return 'PENDING_LARGE_CLAIM';
  return displayStateOf(status, decision);
}
