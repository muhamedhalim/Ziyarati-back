import type {
  CodeListRecord,
  CodeListSource,
} from '../config/code-list-import.service';

/**
 * A code list made for TESTS. Its codes are invented placeholders (SYN-001 ...), never NPHIES, ICD-10-AM or
 * SBS codes, and the store marks it SYNTHETIC so it is never taken for an official list. Real codes only
 * arrive through the official adapters of task T052.
 */
export class SyntheticCodeListSource implements CodeListSource {
  readonly synthetic = true;
  constructor(
    readonly uri: string,
    readonly version: string,
    private readonly list: readonly CodeListRecord[],
    readonly title = 'synthetic list',
  ) {}

  records(): readonly CodeListRecord[] {
    return this.list;
  }
}

/** `n` placeholder codes SYN-001 ... SYN-00n. */
export const syntheticCodes = (n: number): CodeListRecord[] =>
  Array.from({ length: n }, (_, i) => ({
    code: `SYN-${String(i + 1).padStart(3, '0')}`,
    displayEn: `Synthetic code ${i + 1}`,
  }));
