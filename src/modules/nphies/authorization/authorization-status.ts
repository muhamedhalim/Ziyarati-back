import type { TaskOutcome } from '../fhir/parsers/task-response.parser';

/**
 * The business status of a prior authorization, DERIVED from the ledger facts (spec 020, task T109; data-model S2/S3
 * revision 2; R-27; XCIV). It is a pure function of what was recorded, so it can be recomputed at any time and never
 * drifts from the evidence:
 *
 *   DRAFT -> SUBMITTED -> PENDING_AT_PAYER | PARTIALLY_PROCESSED | ADJUDICATED | INFO_REQUESTED | ERROR
 *                      -> OUTCOME_UNKNOWN -> STALLED            (the request message, or a cancel message, is unsettled)
 *   ... -> CANCELLED                                            (only from a parsed cancel Task that completed)
 *
 * The DECISION (Approved / Partially approved / Rejected) is a different fact and is read from the adjudication row only
 * (`adjudication_decision`); no status here, and no processing outcome, ever means "approved".
 */
export type AuthorizationStatus =
  | 'DRAFT'
  | 'SUBMITTED'
  | 'PENDING_AT_PAYER'
  | 'PARTIALLY_PROCESSED'
  | 'ADJUDICATED'
  | 'INFO_REQUESTED'
  | 'ERROR'
  | 'OUTCOME_UNKNOWN'
  | 'STALLED'
  | 'CANCELLED';

export interface DeriveAdjudicationFact {
  processingOutcome: string;
  incompleteResponse: boolean;
}

export interface DeriveFacts {
  /** The request message of the authorization; null while the row is a draft. */
  message: { state: string; responseCode: string | null } | null;
  /** Adjudications of the authorization, NEWEST FIRST. */
  adjudications: DeriveAdjudicationFact[];
  /** An inbound CommunicationRequest about this authorization arrived after the latest adjudication. */
  infoRequestedAfterLatest: boolean;
  /** The latest cancel message of the authorization, with the outcome parsed from its Task response. */
  cancel: { state: string; outcome: TaskOutcome | null } | null;
}

const SETTLED_BASES: ReadonlySet<AuthorizationStatus> = new Set([
  'PENDING_AT_PAYER',
  'PARTIALLY_PROCESSED',
  'ADJUDICATED',
  'INFO_REQUESTED',
]);

/**
 * The adjudication that speaks for the authorization: the latest `complete` one (a payer reissue is a newer complete
 * row), else the latest of any kind. A `queued` or `partial` row that arrives after a `complete` one is stale and never
 * moves the status backwards.
 */
export function speakingAdjudication(
  list: DeriveAdjudicationFact[],
): DeriveAdjudicationFact | null {
  return (
    list.find((a) => a.processingOutcome === 'complete') ?? list[0] ?? null
  );
}

function baseStatus(f: DeriveFacts): AuthorizationStatus {
  const m = f.message;
  if (!m) return 'DRAFT';
  // An unsettled request message (OUTCOME_UNKNOWN, STALLED) is settled BY CONTENT when a parsed response was recorded
  // later (a status check or a focused poll, T149, T150, R-32): the adjudication then speaks, and the message state alone
  // never does. Without such a response the status stays as it was.
  let settledByLaterResponse = false;
  switch (m.state) {
    case 'READY':
    case 'SENDING':
      return 'SUBMITTED';
    case 'OUTCOME_UNKNOWN':
    case 'STALLED':
      if (f.adjudications.length === 0) return m.state as AuthorizationStatus;
      settledByLaterResponse = true;
      break;
    case 'REJECTED':
      return 'ERROR';
    case 'DELIVERED':
      break;
    default:
      return 'OUTCOME_UNKNOWN';
  }
  // A recorded transient-error or fatal-error is an error that no automatic resend repairs (T083, Q53).
  if (!settledByLaterResponse && m.responseCode !== 'ok') return 'ERROR';
  const a = speakingAdjudication(f.adjudications);
  if (!a) return 'ERROR';
  switch (a.processingOutcome) {
    case 'queued':
      return 'PENDING_AT_PAYER';
    case 'partial':
      return 'PARTIALLY_PROCESSED';
    case 'complete':
      return a.incompleteResponse ? 'ERROR' : 'ADJUDICATED';
    default:
      return 'ERROR';
  }
}

export function deriveAuthorizationStatus(f: DeriveFacts): AuthorizationStatus {
  const cancel = f.cancel;
  if (cancel?.state === 'DELIVERED' && cancel.outcome === 'COMPLETED') {
    return 'CANCELLED';
  }
  let status = baseStatus(f);
  if (SETTLED_BASES.has(status) && f.infoRequestedAfterLatest) {
    status = 'INFO_REQUESTED';
  }
  if (cancel && SETTLED_BASES.has(status)) {
    const unsettledCancel =
      cancel.state === 'OUTCOME_UNKNOWN' ||
      cancel.state === 'STALLED' ||
      (cancel.state === 'DELIVERED' && cancel.outcome === 'UNRECOGNISED');
    // The cancel Task could not be read: the subject is not known to be live or cancelled (XCIX, T107).
    if (unsettledCancel) return 'OUTCOME_UNKNOWN';
  }
  return status;
}

export type DisplayState =
  | 'DRAFT'
  | 'SENT'
  | 'PENDING_AT_PAYER'
  | 'PARTIALLY_PROCESSED'
  | 'APPROVED'
  | 'PARTIALLY_APPROVED'
  | 'REJECTED'
  | 'ADJUDICATED_NO_DECISION'
  | 'INFO_REQUESTED'
  | 'ERROR'
  | 'OUTCOME_UNKNOWN'
  | 'STALLED'
  | 'CANCELLED';

/**
 * What the screen says. "Approved", "Partially approved" and "Rejected" come ONLY from `adjudication_decision`; a queued
 * response says "pending at payer" and a partial one "partially processed, awaiting the payer", never "approved".
 */
export function displayStateOf(
  status: AuthorizationStatus,
  decision: string | null,
): DisplayState {
  switch (status) {
    case 'DRAFT':
      return 'DRAFT';
    case 'SUBMITTED':
      return 'SENT';
    case 'ADJUDICATED':
      if (decision === 'APPROVED') return 'APPROVED';
      if (decision === 'PARTIALLY_APPROVED') return 'PARTIALLY_APPROVED';
      if (decision === 'REJECTED') return 'REJECTED';
      return 'ADJUDICATED_NO_DECISION';
    default:
      return status;
  }
}
