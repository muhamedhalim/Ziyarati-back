import type { ValueTransformer } from 'typeorm';

/** What the column transformer needs from the field-encryption service (kept tiny to avoid a cycle). */
export interface FieldCipher {
  encrypt(plaintext: string | null | undefined): string | null | undefined;
  decrypt(value: string | null | undefined): string | null | undefined;
}

/**
 * ORM column transformers are plain objects created at import time, long before Nest builds the
 * service. This holder is the bridge: the service registers itself in `onModuleInit`, and the
 * transformer calls through it. Until then (CLI tools, unit tests that never boot the service) the
 * transformer is a pass-through.
 */
export class FieldCipherRegistry {
  private static instance: FieldCipher | null = null;
  static set(cipher: FieldCipher): void {
    this.instance = cipher;
  }
  static clear(): void {
    this.instance = null;
  }
  static current(): FieldCipher | null {
    return this.instance;
  }
}

/** Encrypts on write, decrypts on read. Legacy plaintext reads through unchanged. */
export const encryptedFieldTransformer: ValueTransformer = {
  to: (value: string | null | undefined) =>
    FieldCipherRegistry.current()?.encrypt(value) ?? value,
  from: (value: string | null | undefined) =>
    FieldCipherRegistry.current()?.decrypt(value) ?? value,
};
