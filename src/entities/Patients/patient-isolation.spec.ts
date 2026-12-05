/**
 * VER-007 (REQ-TEN-019) + spec 022 — the `Patient` account is DELIBERATELY exempt from tenant
 * isolation: one phone-verified account books across many clinics, unlike `Customer`
 * (tenant-scoped per clinic, FND-040). The exemption is only safe while it stays structural:
 *
 *  (a) no entity holds a TypeORM relation to `Patient` (patient-side tables reference it by a plain
 *      `patient_id` column with a database FK), so no tenant query can join into it by accident;
 *  (b) only the patient modules (`modules/patient-auth`, `modules/patient-portal`) and the data
 *      governance registries read or write it — never a clinic/staff module;
 *  (c) the `Patient` entity itself carries no tenant column.
 *
 * Spec 022 retired the dead `PatientService.registerPatient` (BEO-001: it had no route and signed
 * patient tokens with the STAFF secrets). Patient sign-in now lives in `modules/patient-auth` with
 * its own secrets.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';

const SRC_ROOT = path.join(__dirname, '..', '..');

function findTsFiles(dir: string, acc: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules') continue;
      findTsFiles(full, acc);
    } else if (entry.name.endsWith('.ts') && !entry.name.endsWith('.spec.ts')) {
      acc.push(full);
    }
  }
  return acc;
}

const rel = (f: string) => path.relative(SRC_ROOT, f).split(path.sep).join('/');

/** Every non-spec file that imports the Patient entity (module DI wiring included). */
function scanPatientReferences(): string[] {
  const hits: string[] = [];
  for (const file of findTsFiles(SRC_ROOT)) {
    if (file.includes(`${path.sep}entities${path.sep}Patients${path.sep}`))
      continue;
    const contents = fs.readFileSync(file, 'utf8');
    if (/from ['"][^'"]*entities\/Patients\/Patient['"]/.test(contents)) {
      hits.push(rel(file));
    }
  }
  return hits.sort();
}

const ALLOWED_PREFIXES = [
  'modules/patient-auth/',
  'modules/patient-portal/',
  'modules/data-governance/',
];

describe('Patient tenant-isolation exemption stays structural (VER-007, spec 022)', () => {
  it('only the patient modules (and data governance) import the Patient entity', () => {
    const outside = scanPatientReferences().filter(
      (f) => !ALLOWED_PREFIXES.some((p) => f.startsWith(p)),
    );
    expect(outside).toEqual([]);
  });

  it('the retired staff-secret registration path is gone', () => {
    expect(
      fs.existsSync(
        path.join(SRC_ROOT, 'modules', 'auth', 'patient.service.ts'),
      ),
    ).toBe(false);
    expect(
      fs.existsSync(
        path.join(
          SRC_ROOT,
          'modules',
          'auth',
          'dto',
          'register-patient.dto.ts',
        ),
      ),
    ).toBe(false);
  });

  it('no entity holds a TypeORM relation to Patient', () => {
    const entitiesRoot = path.join(SRC_ROOT, 'entities');
    const violators: string[] = [];
    for (const file of findTsFiles(entitiesRoot)) {
      if (file.endsWith(`${path.sep}Patient.ts`)) continue;
      const contents = fs.readFileSync(file, 'utf8');
      if (
        /@(ManyToOne|OneToMany|OneToOne|ManyToMany)\(\s*\(\)\s*=>\s*Patient\b/.test(
          contents,
        )
      ) {
        violators.push(rel(file));
      }
    }
    expect(violators).toEqual([]);
  });

  it('the Patient entity has no tenant column or relation', () => {
    const code = fs
      .readFileSync(path.join(__dirname, 'Patient.ts'), 'utf8')
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/\/\/.*$/gm, '');
    expect(code).not.toMatch(/tenant/i);
  });
});
