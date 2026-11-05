import { ConfigService } from '@nestjs/config';
import { randomBytes } from 'node:crypto';

import { EncryptionService } from '../../../common/crypto/encryption.service';
import { KnowledgeContentCipher } from './knowledge-content-cipher.service';

function cipher(key?: string): KnowledgeContentCipher {
  const enc = new EncryptionService(
    new ConfigService(key ? { CREDENTIALS_ENCRYPTION_KEY: key } : {}),
  );
  enc.onModuleInit();
  return new KnowledgeContentCipher(enc);
}

describe('KnowledgeContentCipher', () => {
  const text = 'Zebra Clinic: patients more than 17 minutes late must rebook. سياسة';

  it('seals knowledge with AES-256-GCM (never plaintext) and opens it back', () => {
    const c = cipher(randomBytes(32).toString('base64'));
    const sealed = c.seal(text);
    expect(sealed.startsWith('enc:v1:')).toBe(true);
    expect(sealed).not.toContain('Zebra');
    expect(c.isSealed(sealed)).toBe(true);
    expect(c.open(sealed)).toBe(text);
    // Fresh IV per call — equal plaintexts do not produce equal ciphertexts.
    expect(c.seal(text)).not.toBe(sealed);
  });

  it('reads legacy plaintext rows unchanged', () => {
    const c = cipher(randomBytes(32).toString('base64'));
    expect(c.open(text)).toBe(text);
    expect(c.isSealed(text)).toBe(false);
  });

  it('a different key cannot read the knowledge (tamper/foreign key fails closed)', () => {
    const sealed = cipher(randomBytes(32).toString('base64')).seal(text);
    expect(() => cipher(randomBytes(32).toString('base64')).open(sealed)).toThrow();
  });

  it('stores plaintext only when no key is configured (local development)', () => {
    const c = cipher();
    expect(c.active).toBe(false);
    expect(c.seal(text)).toBe(text);
  });
});
