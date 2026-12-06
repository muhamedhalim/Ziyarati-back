import { PATIENT_ACCOUNT_ERASURE_STEPS } from './patient-account-erasure.registry';
import { loadEntityMetadata } from './entity-metadata.test-util';

/**
 * Spec 022 (T056) — the account-deletion plan is checked against the REAL entity metadata, so a
 * new patient-side table cannot be added without deciding what deleting the account does to it.
 */
describe('patient account erasure plan', () => {
  const steps = new Map(PATIENT_ACCOUNT_ERASURE_STEPS.map((s) => [s.table, s]));

  it('has a step for the account and for EVERY table with a patient_id column', async () => {
    const tables = (await loadEntityMetadata())
      .filter(
        (m) =>
          m.tableName === 'patients' ||
          m.columns.some((c) => c.databaseName === 'patient_id'),
      )
      .map((m) => m.tableName);
    expect(tables).toEqual(
      expect.arrayContaining([
        'patients',
        'patient_dependents',
        'patient_favorites',
        'patient_communication_preferences',
        'patient_consent_events',
      ]),
    );
    expect(tables.filter((t) => !steps.has(t))).toEqual([]);
  });

  it('names only columns that exist, and every statement is bound to the patient', async () => {
    const metas = new Map(
      (await loadEntityMetadata()).map((m) => [m.tableName, m]),
    );
    const problems: string[] = [];
    for (const step of PATIENT_ACCOUNT_ERASURE_STEPS) {
      const meta = metas.get(step.table);
      if (!meta) {
        problems.push(`${step.id}: unknown table ${step.table}`);
        continue;
      }
      if (step.action === 'retain') {
        if (step.sql) problems.push(`${step.id}: retain must not run SQL`);
        if (!step.reason) problems.push(`${step.id}: retain needs a reason`);
        continue;
      }
      if (!step.sql?.includes('$1'))
        problems.push(`${step.id}: not bound to the patient`);
      if (step.action === 'revoke' && !step.reason)
        problems.push(`${step.id}: revoke needs a reason`);
      const cols = new Set(meta.columns.map((c) => c.databaseName));
      for (const m of (step.sql ?? '').matchAll(/"([A-Za-z_]+)"\s*=(?!=)/g)) {
        if (!cols.has(m[1]))
          problems.push(`${step.id}: ${step.table} has no column ${m[1]}`);
      }
    }
    expect(problems).toEqual([]);
  });

  it('clears the account last, so every other step still finds the patient', () => {
    expect(PATIENT_ACCOUNT_ERASURE_STEPS.at(-1)?.table).toBe('patients');
  });

  it('never touches clinic-owned tables', () => {
    const clinicTables = /"(customers|appointments|invoices|payments)"/;
    expect(
      PATIENT_ACCOUNT_ERASURE_STEPS.filter((s) =>
        clinicTables.test(s.sql ?? ''),
      ).map((s) => s.id),
    ).toEqual([]);
  });
});
