/**
 * Guard for `test/utils/nphies-db-lock.setup.ts`: a database spec that touches the single, global evidence data key
 * must be one the lock serialises. Without it a new spec (or a dropped config line) brings back intermittent
 * "duplicate key UQ_data_encryption_keys_active" failures that only show up when workers happen to overlap.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';

import {
  NPHIES_DB_SPEC,
  NPHIES_DB_TIMEOUT_MS,
} from '../../../../test/utils/nphies-db-lock.setup';

const SRC = resolve(__dirname, '../../..');

const specFiles = (dir: string, out: string[] = []): string[] => {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) specFiles(full, out);
    else if (full.endsWith('.spec.ts')) out.push(full);
  }
  return out;
};

describe('NPHIES database specs are serialised', () => {
  it('the unit config loads the lock', () => {
    const pkg = JSON.parse(
      readFileSync(resolve(SRC, '../package.json'), 'utf8'),
    ) as { jest: { setupFilesAfterEnv?: string[] } };
    expect(pkg.jest.setupFilesAfterEnv).toContain(
      '<rootDir>/../test/utils/nphies-db-lock.setup.ts',
    );
  });

  it('gives their database hooks more than the 5 s default', () => {
    const setup = readFileSync(
      resolve(SRC, '../test/utils/nphies-db-lock.setup.ts'),
      'utf8',
    );
    expect(setup).toContain('jest.setTimeout(NPHIES_DB_TIMEOUT_MS)');
    expect(NPHIES_DB_TIMEOUT_MS).toBeGreaterThanOrEqual(60_000);
  });

  it('every spec that uses the evidence key against a real database is covered by it', () => {
    const touchesSharedKey = specFiles(SRC).filter((file) => {
      if (file === __filename) return false;
      const text = readFileSync(file, 'utf8');
      // `ClaimHarness` opens the database and builds the cipher itself; other specs do both in the file.
      return (
        /new ClaimHarness\(/.test(text) ||
        (text.includes('SeedDataSource') &&
          /NphiesEvidenceCipher|EVIDENCE_KEY_PURPOSE|'nphies-evidence'/.test(
            text,
          ))
      );
    });
    expect(touchesSharedKey.length).toBeGreaterThan(10); // the scan really ran
    expect(touchesSharedKey.filter((f) => !NPHIES_DB_SPEC.test(f))).toEqual([]);
  });
});
