import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';

/**
 * P2-05 architecture guard. Removing every version of an S3 object needs `s3:DeleteObjectVersion`, which the
 * API task role is meant NOT to have. If request-path code called `purgeObject` / `purgeTenantPrefix` again
 * it would fail (AccessDenied, swallowed as ORPHANED_OBJECT) the moment the restricted IAM profile is on.
 * So the only callers allowed are the worker's processor and the operator-run offboarding service.
 */
const SRC = join(__dirname, '..', '..');

const ALLOWED_CALLERS = new Set([
  // the definitions
  'modules/storage/storage.service.ts',
  // the worker consumer
  'worker/processors/storage-purge.processor.ts',
  // operator CLI (`src/tenant-offboard.ts`) - runs with the operator's credentials, not the API role
  'modules/data-governance/tenant-offboarding.service.ts',
  // operator CLI (`src/demo-data-reset-run.ts`): the one-time demo-data reset purges each deleted clinic's prefix
  'maintenance/demo-reset/storage.ts',
]);

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) walk(full, out);
    else if (
      full.endsWith('.ts') &&
      !full.endsWith('.spec.ts') &&
      !full.endsWith('.d.ts')
    )
      out.push(full);
  }
  return out;
}

const files = walk(SRC).map((f) => ({
  rel: relative(SRC, f).split(sep).join('/'),
  text: readFileSync(f, 'utf8'),
}));

describe('S3 version-purge boundary', () => {
  it('only the worker processor and the operator offboarding service call the purge methods', () => {
    const offenders = files
      .filter((f) => /\.\s*(purgeObject|purgeTenantPrefix)\s*\(/.test(f.text))
      .map((f) => f.rel)
      .filter((rel) => !ALLOWED_CALLERS.has(rel));
    expect(offenders).toEqual([]);
  });

  it('no source file outside the storage service builds a version-delete S3 command', () => {
    const offenders = files
      .filter((f) =>
        /ListObjectVersionsCommand|DeleteObjectsCommand/.test(f.text),
      )
      .map((f) => f.rel)
      .filter((rel) => rel !== 'modules/storage/storage.service.ts');
    expect(offenders).toEqual([]);
  });

  it('the purge consumer is registered in the worker root and never in the HTTP API root', () => {
    const worker = files.find((f) => f.rel === 'worker.module.ts')!;
    const app = files.find((f) => f.rel === 'app.module.ts')!;
    expect(worker.text).toContain('StoragePurgeProcessor');
    expect(app.text).not.toContain('StoragePurgeProcessor');
  });

  it('the API request path only imports the request writer, never the processor', () => {
    const offenders = files
      .filter(
        (f) => !f.rel.startsWith('worker/') && f.rel !== 'worker.module.ts',
      )
      .filter((f) => f.text.includes('storage-purge.processor'))
      .map((f) => f.rel);
    expect(offenders).toEqual([]);
  });
});
