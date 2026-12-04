import {
  checkSignature,
  signWebhook,
  WEBHOOK_TOLERANCE_SECONDS,
} from './webhook-signature';

describe('Standard Webhooks signature', () => {
  // The published Standard Webhooks example. Not a credential: it is the public test vector from the
  // specification, and the expected signature below only matches this exact value.
  const secret = 'whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw'; // gitleaks:allow
  const id = 'msg_p5jXN8AQM9LWM0D4loKWxJek';
  const timestamp = '1614265330';
  const body = Buffer.from('{"test": 2432232314}');
  const signature = 'v1,g0hM9SsE+OTPJTGt/tmIKtSyZlE3uFJELVlNIOLJ1OE=';
  const now = Number(timestamp) * 1000;
  const check = (
    over: Partial<{ id: string; timestamp: string; signature: string }> = {},
    options: { secrets?: string[]; body?: Buffer; now?: number } = {},
  ) =>
    checkSignature(
      options.secrets ?? [secret],
      { id, timestamp, signature, ...over },
      options.body ?? body,
      options.now ?? now,
    );

  it('matches the published vector', () => {
    expect(`v1,${signWebhook(secret, id, timestamp, body)}`).toBe(signature);
    expect(check()).toBeUndefined();
  });

  it('refuses a changed body, id, signature or secret', () => {
    expect(check({}, { body: Buffer.from('{"test": 1}') })).toBe(
      'BAD_SIGNATURE',
    );
    expect(check({ id: 'msg_other' })).toBe('BAD_SIGNATURE');
    expect(check({ signature: 'v1,AAAA' })).toBe('BAD_SIGNATURE');
    expect(check({ signature: signature.replace('v1,', 'v2,') })).toBe(
      'BAD_SIGNATURE',
    );
    expect(check({}, { secrets: ['whsec_b3RoZXI='] })).toBe('BAD_SIGNATURE');
  });

  it('refuses everything when no secret is configured', () => {
    expect(check({}, { secrets: [] })).toBe('BAD_SIGNATURE');
    expect(check({}, { secrets: ['whsec_'] })).toBe('BAD_SIGNATURE');
  });

  it('accepts the secret being rotated out and several offered signatures', () => {
    expect(
      check({}, { secrets: ['whsec_bmV3LXNlY3JldA==', secret] }),
    ).toBeUndefined();
    expect(check({ signature: `v1,AAAA ${signature}` })).toBeUndefined();
  });

  it('refuses a delivery outside the time window, either way', () => {
    const edge = WEBHOOK_TOLERANCE_SECONDS * 1000;
    expect(check({}, { now: now + edge })).toBeUndefined();
    expect(check({}, { now: now + edge + 1000 })).toBe('STALE_TIMESTAMP');
    expect(check({}, { now: now - edge - 1000 })).toBe('STALE_TIMESTAMP');
    expect(check({ timestamp: 'soon' })).toBe('STALE_TIMESTAMP');
  });

  it('refuses missing headers', () => {
    expect(check({ id: '' })).toBe('MISSING_HEADERS');
    expect(check({ signature: '' })).toBe('MISSING_HEADERS');
    expect(check({ timestamp: '' })).toBe('MISSING_HEADERS');
  });
});
