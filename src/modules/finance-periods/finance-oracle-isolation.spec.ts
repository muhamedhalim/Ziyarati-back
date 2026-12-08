/**
 * Guard for `test/utils/shared-db-lock.setup.ts`: every spec that loads the finance oracle fixture (fixed clinic ids,
 * deleted and re-seeded per suite) must be one the lock serialises. Without it, suites in parallel workers delete each
 * other's clinic mid-test ("violates foreign key constraint", Deploy run 48049827776).
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';

import {
  dbLockFor,
  FINANCE_ORACLE_DB_LOCK,
} from '../../../test/utils/shared-db-lock.setup';

const SRC = resolve(__dirname, '../..');

const specFiles = (dir: string, out: string[] = []): string[] => {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) specFiles(full, out);
    else if (full.endsWith('.spec.ts')) out.push(full);
  }
  return out;
};

describe('finance oracle specs are serialised', () => {
  it('every spec that mentions the fixture module holds the finance oracle lock', () => {
    // Wider than the setup's own import match on purpose: a `require()` or dynamic import must not slip through.
    const users = specFiles(SRC).filter(
      (file) =>
        file !== __filename &&
        readFileSync(file, 'utf8').includes('finance-oracle.seed'),
    );
    expect(users.length).toBeGreaterThanOrEqual(10); // the scan really ran
    expect(
      users.filter((file) => dbLockFor(file) !== FINANCE_ORACLE_DB_LOCK),
    ).toEqual([]);
  });

  it('leaves specs that do not use the fixture unlocked', () => {
    expect(dbLockFor(__filename)).toBeNull();
  });
});
