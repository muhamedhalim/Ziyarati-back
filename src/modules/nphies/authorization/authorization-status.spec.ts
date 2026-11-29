import {
  DeriveFacts,
  deriveAuthorizationStatus,
  displayStateOf,
  speakingAdjudication,
} from './authorization-status';

const delivered = { state: 'DELIVERED', responseCode: 'ok' };
const facts = (over: Partial<DeriveFacts> = {}): DeriveFacts => ({
  message: delivered,
  adjudications: [],
  infoRequestedAfterLatest: false,
  cancel: null,
  ...over,
});
const adj = (processingOutcome: string, incompleteResponse = false) => ({
  processingOutcome,
  incompleteResponse,
});

describe('prior-authorization status derivation (T109, S2/S3 revision 2)', () => {
  it('no message is a draft; READY and SENDING are submitted', () => {
    expect(deriveAuthorizationStatus(facts({ message: null }))).toBe('DRAFT');
    for (const state of ['READY', 'SENDING']) {
      expect(
        deriveAuthorizationStatus(
          facts({ message: { state, responseCode: null } }),
        ),
      ).toBe('SUBMITTED');
    }
  });

  it('an unsettled message is OUTCOME_UNKNOWN, a stalled one is STALLED, a rejected one is ERROR', () => {
    expect(
      deriveAuthorizationStatus(
        facts({ message: { state: 'OUTCOME_UNKNOWN', responseCode: null } }),
      ),
    ).toBe('OUTCOME_UNKNOWN');
    expect(
      deriveAuthorizationStatus(
        facts({ message: { state: 'STALLED', responseCode: null } }),
      ),
    ).toBe('STALLED');
    expect(
      deriveAuthorizationStatus(
        facts({ message: { state: 'REJECTED', responseCode: null } }),
      ),
    ).toBe('ERROR');
  });

  it('a queued response is PENDING_AT_PAYER, never approved', () => {
    expect(
      deriveAuthorizationStatus(facts({ adjudications: [adj('queued')] })),
    ).toBe('PENDING_AT_PAYER');
  });

  it('a partial response is PARTIALLY_PROCESSED and drives no decision', () => {
    expect(
      deriveAuthorizationStatus(facts({ adjudications: [adj('partial')] })),
    ).toBe('PARTIALLY_PROCESSED');
  });

  it('a complete response is ADJUDICATED; an incomplete complete one is ERROR', () => {
    expect(
      deriveAuthorizationStatus(facts({ adjudications: [adj('complete')] })),
    ).toBe('ADJUDICATED');
    expect(
      deriveAuthorizationStatus(
        facts({ adjudications: [adj('complete', true)] }),
      ),
    ).toBe('ERROR');
  });

  it('an error outcome, a transient-error, a fatal-error and a delivered message with no ClaimResponse are ERROR', () => {
    expect(
      deriveAuthorizationStatus(facts({ adjudications: [adj('error')] })),
    ).toBe('ERROR');
    expect(
      deriveAuthorizationStatus(
        facts({
          message: { state: 'DELIVERED', responseCode: 'transient-error' },
        }),
      ),
    ).toBe('ERROR');
    expect(
      deriveAuthorizationStatus(
        facts({ message: { state: 'DELIVERED', responseCode: 'fatal-error' } }),
      ),
    ).toBe('ERROR');
    expect(deriveAuthorizationStatus(facts())).toBe('ERROR');
  });

  it('partial then complete: the complete response speaks (newest first list)', () => {
    expect(
      deriveAuthorizationStatus(
        facts({ adjudications: [adj('complete'), adj('partial')] }),
      ),
    ).toBe('ADJUDICATED');
  });

  it('a stale queued or partial row that arrives AFTER a complete one never moves the status back', () => {
    expect(
      deriveAuthorizationStatus(
        facts({ adjudications: [adj('queued'), adj('complete')] }),
      ),
    ).toBe('ADJUDICATED');
    expect(
      speakingAdjudication([adj('partial'), adj('complete')])
        ?.processingOutcome,
    ).toBe('complete');
  });

  it('information requested overlays a pending, partial or adjudicated state only', () => {
    for (const o of ['queued', 'partial', 'complete']) {
      expect(
        deriveAuthorizationStatus(
          facts({ adjudications: [adj(o)], infoRequestedAfterLatest: true }),
        ),
      ).toBe('INFO_REQUESTED');
    }
    expect(
      deriveAuthorizationStatus(
        facts({
          adjudications: [adj('error')],
          infoRequestedAfterLatest: true,
        }),
      ),
    ).toBe('ERROR');
    expect(
      deriveAuthorizationStatus(
        facts({
          message: { state: 'OUTCOME_UNKNOWN', responseCode: null },
          infoRequestedAfterLatest: true,
        }),
      ),
    ).toBe('OUTCOME_UNKNOWN');
  });

  it('a cancel Task that completed makes it CANCELLED, and only that', () => {
    const base = facts({ adjudications: [adj('complete')] });
    expect(
      deriveAuthorizationStatus({
        ...base,
        cancel: { state: 'DELIVERED', outcome: 'COMPLETED' },
      }),
    ).toBe('CANCELLED');
    expect(
      deriveAuthorizationStatus({
        ...base,
        cancel: { state: 'DELIVERED', outcome: 'FAILED' },
      }),
    ).toBe('ADJUDICATED');
    expect(
      deriveAuthorizationStatus({
        ...base,
        cancel: { state: 'DELIVERED', outcome: 'IN_PROGRESS' },
      }),
    ).toBe('ADJUDICATED');
    expect(
      deriveAuthorizationStatus({
        ...base,
        cancel: { state: 'READY', outcome: null },
      }),
    ).toBe('ADJUDICATED');
  });

  it('an unreadable or unsettled cancel makes the subject OUTCOME_UNKNOWN (T107)', () => {
    const base = facts({ adjudications: [adj('complete')] });
    expect(
      deriveAuthorizationStatus({
        ...base,
        cancel: { state: 'DELIVERED', outcome: 'UNRECOGNISED' },
      }),
    ).toBe('OUTCOME_UNKNOWN');
    expect(
      deriveAuthorizationStatus({
        ...base,
        cancel: { state: 'OUTCOME_UNKNOWN', outcome: null },
      }),
    ).toBe('OUTCOME_UNKNOWN');
    expect(
      deriveAuthorizationStatus({
        ...base,
        cancel: { state: 'STALLED', outcome: null },
      }),
    ).toBe('OUTCOME_UNKNOWN');
  });

  it('the displayed decision comes only from the decision, never from the processing outcome', () => {
    expect(displayStateOf('ADJUDICATED', 'APPROVED')).toBe('APPROVED');
    expect(displayStateOf('ADJUDICATED', 'PARTIALLY_APPROVED')).toBe(
      'PARTIALLY_APPROVED',
    );
    expect(displayStateOf('ADJUDICATED', 'REJECTED')).toBe('REJECTED');
    expect(displayStateOf('ADJUDICATED', null)).toBe('ADJUDICATED_NO_DECISION');
    expect(displayStateOf('ADJUDICATED', 'UNRECOGNISED')).toBe(
      'ADJUDICATED_NO_DECISION',
    );
    // a pending or partial response never shows a decision, even if one is passed
    expect(displayStateOf('PENDING_AT_PAYER', 'APPROVED')).toBe(
      'PENDING_AT_PAYER',
    );
    expect(displayStateOf('PARTIALLY_PROCESSED', 'APPROVED')).toBe(
      'PARTIALLY_PROCESSED',
    );
    expect(displayStateOf('SUBMITTED', null)).toBe('SENT');
  });
});
