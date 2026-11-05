import { Injectable, Logger } from '@nestjs/common';

import { EncryptionService } from '../../../common/crypto/encryption.service';

/**
 * Application-level encryption for clinic knowledge at rest: the text of every
 * knowledge chunk (`ai_knowledge_bases.content`) and the body of every
 * inline knowledge source (`ai_training_files.source_text` — manual text and
 * the clinic template's answers).
 *
 * It is a thin, knowledge-specific seam over the platform's existing
 * `EncryptionService` (AES-256-GCM, versioned `enc:v1:` envelope, key from
 * `CREDENTIALS_ENCRYPTION_KEY`, which production refuses to boot without and
 * which is injected from the secret store — never from the database that holds
 * the ciphertext). No new key, no new algorithm.
 *
 * Two deliberate properties:
 *  - LEGACY TOLERANT on read: rows written before this existed are plaintext,
 *    and `EncryptionService.decrypt` returns an un-enveloped value unchanged, so
 *    nothing has to be migrated in one go. Rewriting a row encrypts it.
 *  - DEGRADES IN DEV ONLY: with no key configured (a local stack), values are
 *    stored as plaintext rather than failing every knowledge write. Production
 *    cannot reach this branch because env validation requires the key.
 *
 * The decrypted text is never logged by this class or its callers.
 */
@Injectable()
export class KnowledgeContentCipher {
  private readonly logger = new Logger('KnowledgeContentCipher');
  private warned = false;

  constructor(private readonly encryption: EncryptionService) {}

  get active(): boolean {
    return this.encryption.configured;
  }

  seal(plaintext: string): string {
    if (!this.encryption.configured) {
      if (!this.warned) {
        this.warned = true;
        this.logger.warn(
          'CREDENTIALS_ENCRYPTION_KEY is not set — knowledge content is stored unencrypted (development only).',
        );
      }
      return plaintext;
    }
    return this.encryption.encrypt(plaintext);
  }

  open(stored: string): string;
  open(stored: string | null | undefined): string | null | undefined;
  open(stored: string | null | undefined): string | null | undefined {
    if (stored === null || stored === undefined || stored === '') return stored;
    if (!this.encryption.isEncrypted(stored)) return stored;
    return this.encryption.decrypt(stored);
  }

  isSealed(stored: string | null | undefined): boolean {
    return !!stored && this.encryption.isEncrypted(stored);
  }
}
