import {
  isBoundCsrfToken,
  issueBoundCsrfToken,
  unverifiedSid,
  verifyBoundCsrfToken,
} from './csrf-token.util';

describe('session-bound CSRF tokens (T-203)', () => {
  const secret = 's3cret:csrf';

  it('verifies for the session it was issued for, and only that session', () => {
    const t = issueBoundCsrfToken(secret, 'sid-1');
    expect(isBoundCsrfToken(t)).toBe(true);
    expect(verifyBoundCsrfToken(secret, t, 'sid-1')).toBe(true);
    expect(verifyBoundCsrfToken(secret, t, 'sid-2')).toBe(false);
    expect(verifyBoundCsrfToken('other:csrf', t, 'sid-1')).toBe(false);
  });

  it('rejects a planted value: random hex, a forged MAC, or a swapped nonce', () => {
    const t = issueBoundCsrfToken(secret, 'sid-1');
    const [nonce, mac] = t.split('.');
    expect(verifyBoundCsrfToken(secret, 'a'.repeat(64), 'sid-1')).toBe(false);
    expect(
      verifyBoundCsrfToken(secret, `${nonce}.${'A'.repeat(43)}`, 'sid-1'),
    ).toBe(false);
    expect(
      verifyBoundCsrfToken(secret, `${'B'.repeat(32)}.${mac}`, 'sid-1'),
    ).toBe(false);
  });

  it('issues a fresh token every time', () => {
    expect(issueBoundCsrfToken(secret, 'sid-1')).not.toBe(
      issueBoundCsrfToken(secret, 'sid-1'),
    );
  });

  it('reads sid from a JWT payload without trusting it, and tolerates garbage', () => {
    const b64 = (o: object) =>
      Buffer.from(JSON.stringify(o)).toString('base64url');
    expect(
      unverifiedSid(`${b64({ alg: 'HS256' })}.${b64({ sid: 'abc' })}.sig`),
    ).toBe('abc');
    expect(
      unverifiedSid(`${b64({})}.${b64({ sub: 'x' })}.sig`),
    ).toBeUndefined();
    expect(unverifiedSid('not-a-jwt')).toBeUndefined();
    expect(unverifiedSid(undefined)).toBeUndefined();
  });
});
