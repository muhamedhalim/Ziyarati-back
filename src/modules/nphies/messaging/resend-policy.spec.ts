import {
  DEFAULT_RESEND_CONFIG,
  ResendProgress,
  decideAfterTransientError,
  decideAfterUnknown,
  kindOfEvent,
  resendDelayMs,
} from './resend-policy';

const P = (over: Partial<ResendProgress> = {}): ResendProgress => ({
  resendsDone: 0,
  focusedPollDone: false,
  statusCheckDone: false,
  messageAgeSeconds: 10,
  ...over,
});
const max = DEFAULT_RESEND_CONFIG.maxResends;

describe('resend policy (T082)', () => {
  it('resends the same message with a growing, capped backoff and records the age', () => {
    const d = decideAfterUnknown('CLAIM', P({ messageAgeSeconds: 42 }));
    expect(d).toMatchObject({ action: 'RESEND', messageAgeSeconds: 42 });
    expect(resendDelayMs(1, DEFAULT_RESEND_CONFIG)).toBe(30_000);
    expect(resendDelayMs(2, DEFAULT_RESEND_CONFIG)).toBe(60_000);
    expect(resendDelayMs(50, DEFAULT_RESEND_CONFIG)).toBe(
      DEFAULT_RESEND_CONFIG.maxBackoffMs,
    );
  });

  it.each(['ELIGIBILITY', 'STATUS_CHECK', 'OTHER'] as const)(
    '%s: resends then STALLED, never polled or status-checked (Q4)',
    (kind) => {
      expect(decideAfterUnknown(kind, P({ resendsDone: max }))).toEqual({
        action: 'STALLED',
        reason: 'RESEND_BOUND_EXHAUSTED',
      });
    },
  );

  it.each(['PRIOR_AUTH', 'CLAIM'] as const)(
    '%s: resend, focused poll, status check, STALLED (Q6)',
    (kind) => {
      let p = P({ resendsDone: max });
      expect(decideAfterUnknown(kind, p)).toEqual({ action: 'FOCUSED_POLL' });
      p = { ...p, focusedPollDone: true };
      expect(decideAfterUnknown(kind, p)).toEqual({ action: 'STATUS_CHECK' });
      p = { ...p, statusCheckDone: true };
      expect(decideAfterUnknown(kind, p)).toEqual({
        action: 'STALLED',
        reason: 'RECOVERY_STEPS_EXHAUSTED',
      });
    },
  );

  it.each(['COMMUNICATION', 'PAYMENT_NOTICE'] as const)(
    '%s: resend, focused poll, STALLED, and no status check until T084 confirms one',
    (kind) => {
      const p = P({ resendsDone: max });
      expect(decideAfterUnknown(kind, p)).toEqual({ action: 'FOCUSED_POLL' });
      expect(decideAfterUnknown(kind, { ...p, focusedPollDone: true })).toEqual(
        {
          action: 'STALLED',
          reason: 'RECOVERY_STEPS_EXHAUSTED',
        },
      );
      expect(
        decideAfterUnknown(
          kind,
          { ...p, focusedPollDone: true },
          { ...DEFAULT_RESEND_CONFIG, statusCheckForCommunications: true },
        ),
      ).toEqual({ action: 'STATUS_CHECK' });
    },
  );

  it('a transient-error is never resent automatically', () => {
    expect(decideAfterTransientError()).toEqual({
      action: 'NO_AUTOMATIC_RESEND',
    });
  });

  it('enforces a maximum resend age only when one is configured', () => {
    const old = P({ messageAgeSeconds: 10_000_000 });
    expect(decideAfterUnknown('CLAIM', old)).toMatchObject({
      action: 'RESEND',
    });
    expect(
      decideAfterUnknown('CLAIM', old, {
        ...DEFAULT_RESEND_CONFIG,
        maxResendAgeSeconds: 3600,
      }),
    ).toEqual({
      action: 'STALLED',
      reason: 'RESEND_AGE_EXCEEDED',
    });
  });

  it('never yields a decision that creates a new message', () => {
    for (const kind of [
      'ELIGIBILITY',
      'CLAIM',
      'COMMUNICATION',
      'OTHER',
    ] as const) {
      for (let n = 0; n <= max + 2; n += 1) {
        const d = decideAfterUnknown(
          kind,
          P({
            resendsDone: n,
            focusedPollDone: n > max,
            statusCheckDone: n > max + 1,
          }),
        );
        expect(['RESEND', 'FOCUSED_POLL', 'STATUS_CHECK', 'STALLED']).toContain(
          d.action,
        );
      }
    }
  });

  it('maps events to kinds', () => {
    expect(kindOfEvent('eligibility-request')).toBe('ELIGIBILITY');
    expect(kindOfEvent('claim-request')).toBe('CLAIM');
    expect(kindOfEvent('payment-notice')).toBe('PAYMENT_NOTICE');
    expect(kindOfEvent('mystery')).toBe('OTHER');
  });
});
