import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

/**
 * docs/ADR_PATIENT_RECORD_OWNERSHIP.md (audit S-12): the patient account
 * (`patients`, `patient_dependents`) and the clinic record (`customers`) are
 * each authoritative in their own scope and are never synced. Reads across
 * the boundary are fine; writes are not.
 */
const SRC = join(__dirname, '..', '..');
const PATIENT_SIDE = ['modules/patient-portal/', 'modules/patient-auth/'];
const ERASURE_REGISTRY =
  'modules/data-governance/patient-account-erasure.registry.ts';

function sources(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) {
      if (entry === 'migrations' || entry === 'seed') continue;
      out.push(...sources(full));
    } else if (full.endsWith('.ts') && !full.endsWith('.spec.ts')) {
      out.push(full);
    }
  }
  return out;
}

const rel = (f: string) => relative(SRC, f).replace(/\\/g, '/');
const writes = (table: string) =>
  new RegExp(
    `(INSERT\\s+INTO|UPDATE|DELETE\\s+FROM)\\s+"?${table}"?(\\s|$)`,
    'i',
  );

export const CUSTOMER_WRITE = [
  writes('customers'),
  /InjectRepository\(\s*Customer\s*\)/,
  /getRepository\(\s*Customer\s*\)/,
];
export const PATIENT_WRITE = [
  writes('patients'),
  writes('patient_dependents'),
  /InjectRepository\(\s*(Patient|PatientDependent)\s*\)/,
  /getRepository\(\s*(Patient|PatientDependent)\s*\)/,
];

describe('patient account vs clinic record ownership (S-12)', () => {
  const files = sources(SRC).filter((f) => !rel(f).startsWith('entities/'));

  it('the patterns see what they are for (control)', () => {
    expect(CUSTOMER_WRITE.some((r) => r.test('UPDATE "customers" SET'))).toBe(
      true,
    );
    expect(CUSTOMER_WRITE.some((r) => r.test('SELECT 1 FROM customers'))).toBe(
      false,
    );
    expect(
      PATIENT_WRITE.some((r) => r.test('@InjectRepository(Patient)')),
    ).toBe(true);
    expect(PATIENT_WRITE.some((r) => r.test('JOIN "patients" pt ON'))).toBe(
      false,
    );
  });

  it('the patient side never writes clinic records except through CustomerService', () => {
    const offenders = files
      .filter((f) => PATIENT_SIDE.some((p) => rel(f).startsWith(p)))
      .filter((f) => {
        const text = readFileSync(f, 'utf8');
        return CUSTOMER_WRITE.some((r) => r.test(text));
      })
      .map(rel);
    expect(offenders).toEqual([]);
  });

  it('only the patient side (and account erasure) writes patient accounts', () => {
    const offenders = files
      .filter((f) => !PATIENT_SIDE.some((p) => rel(f).startsWith(p)))
      .filter((f) => rel(f) !== ERASURE_REGISTRY)
      .filter((f) => {
        const text = readFileSync(f, 'utf8');
        return PATIENT_WRITE.some((r) => r.test(text));
      })
      .map(rel);
    expect(offenders).toEqual([]);
  });
});
