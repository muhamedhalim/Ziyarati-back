import type { ValueTransformer } from 'typeorm';

import { encryptedFieldTransformer } from './field-cipher.registry';

/** A small object stored as one encrypted text column (same cipher as encrypted string columns). */
export const encryptedJsonTransformer: ValueTransformer = {
  to: (value: unknown) =>
    value === null || value === undefined
      ? value
      : (encryptedFieldTransformer.to(JSON.stringify(value)) as string),
  from: (value: string | null | undefined): unknown =>
    value ? JSON.parse(encryptedFieldTransformer.from(value) as string) : value,
};
