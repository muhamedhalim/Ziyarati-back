import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  randomBytes,
} from 'node:crypto';

/**
 * Keyed hashing and short-lived encryption for the OTP flow. Every key is derived from
 * PATIENT_OTP_PEPPER (a secret, never in Valkey), so a dump of Valkey yields neither a code nor a
 * phone number.
 */
function subkey(pepper: string, purpose: string): Buffer {
  return createHash('sha256').update(`${purpose}\u0000${pepper}`).digest();
}

/** Keyed digest of an E.164 number — limiter subject and cooldown key part. */
export function phoneDigest(pepper: string, e164: string): string {
  return createHmac('sha256', subkey(pepper, 'phone-digest'))
    .update(e164)
    .digest('hex')
    .slice(0, 40);
}

/** Keyed digest of a client address — limiter subject. */
export function clientDigest(pepper: string, client: string): string {
  return createHmac('sha256', subkey(pepper, 'client-digest'))
    .update(client)
    .digest('hex')
    .slice(0, 40);
}

/** HMAC of a code bound to its challenge — what Valkey stores instead of the code. */
export function codeHmac(
  pepper: string,
  challengeId: string,
  code: string,
): string {
  return createHmac('sha256', subkey(pepper, 'otp-code'))
    .update(`${challengeId}:${code}`)
    .digest('hex');
}

/** AES-256-GCM, `iv.tag.ciphertext` base64url — the phone held for the challenge's 5 minutes. */
export function sealPhone(
  pepper: string,
  challengeId: string,
  e164: string,
): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv(
    'aes-256-gcm',
    subkey(pepper, 'otp-phone-seal'),
    iv,
  );
  cipher.setAAD(Buffer.from(challengeId));
  const ct = Buffer.concat([cipher.update(e164, 'utf8'), cipher.final()]);
  return [iv, cipher.getAuthTag(), ct]
    .map((b) => b.toString('base64url'))
    .join('.');
}

export function openPhone(
  pepper: string,
  challengeId: string,
  sealed: string,
): string | null {
  try {
    const [iv, tag, ct] = sealed
      .split('.')
      .map((p) => Buffer.from(p, 'base64url'));
    const decipher = createDecipheriv(
      'aes-256-gcm',
      subkey(pepper, 'otp-phone-seal'),
      iv,
    );
    decipher.setAAD(Buffer.from(challengeId));
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ct), decipher.final()]).toString(
      'utf8',
    );
  } catch {
    return null;
  }
}

/** `+966501234567` → `+9665******67` (what the API may show back). */
export function maskE164(e164: string): string {
  if (e164.length < 8) return '***';
  return `${e164.slice(0, 5)}${'*'.repeat(Math.max(0, e164.length - 7))}${e164.slice(-2)}`;
}
