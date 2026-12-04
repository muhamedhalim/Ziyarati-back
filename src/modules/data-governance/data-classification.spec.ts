import {
  classifyTable,
  DATA_CLASSIFICATION,
  NEVER_EXTERNAL_BY_DEFAULT,
  tablesHolding,
} from './data-classification';
import { NPHIES_TABLES } from './finance-immutable-tables';
import {
  NEVER_AUTO_PURGED,
  NPHIES_RETENTION,
  NPHIES_RETENTION_CLASS,
} from './retention-policy';
import { loadEntityMetadata } from './entity-metadata.test-util';

/**
 * Residency plan P16. The registry is only useful if it cannot silently fall
 * behind the schema, so it is checked against the real entity metadata.
 */
describe('data classification registry', () => {
  let tables: string[];

  beforeAll(async () => {
    tables = (await loadEntityMetadata()).map((m) => m.tableName);
  });

  it('classifies every table — a new entity must be given a class', () => {
    // Guards against a vacuous pass if the entity glob ever resolves to nothing.
    expect(tables.length).toBeGreaterThan(100);
    const unclassified = tables.filter((t) => !classifyTable(t));
    expect(unclassified).toEqual([]);
  });

  it('names no table that does not exist (no stale rows)', () => {
    const known = new Set(tables);
    expect(
      DATA_CLASSIFICATION.map((c) => c.table).filter((t) => !known.has(t)),
    ).toEqual([]);
  });

  it('has one row per table', () => {
    const names = DATA_CLASSIFICATION.map((c) => c.table);
    expect(new Set(names).size).toBe(names.length);
  });

  it('gives every row a purpose', () => {
    expect(
      DATA_CLASSIFICATION.filter((c) => !c.purpose.trim()).map((c) => c.table),
    ).toEqual([]);
  });

  it('names a data subject for every table that can hold personal or health data', () => {
    const personal = DATA_CLASSIFICATION.filter((c) =>
      c.classes.some((k) => k === 'D2' || k === 'D3' || k === 'D4'),
    );
    expect(
      personal.filter((c) => c.subjects.length === 0).map((c) => c.table),
    ).toEqual([]);
  });

  it('puts the patient record in the strictest classes', () => {
    expect(classifyTable('customers')?.classes).toEqual(['D2', 'D3', 'D4']);
    expect(classifyTable('clinical_entries')?.classes).toContain('D4');
    expect(classifyTable('customer_profiles')?.classes).toContain('D4');
  });

  it('never classifies a credential-bearing table as less than D6', () => {
    for (const t of [
      'users',
      'refresh_tokens',
      'password_resets',
      'api_keys',
      'whatsapp_accounts',
    ]) {
      expect(classifyTable(t)?.classes).toContain('D6');
    }
  });

  it('exposes the lookup helpers', () => {
    // Exact set: the original pin was ['customers']; added since: the NPHIES tables (spec 020) and
    // `invoices` (spec 021: a zero-rated healthcare VAT invoice freezes the buyer's national ID; the reported document repeats it).
    expect([...tablesHolding('D3')].sort()).toEqual(
      [
        'customers',
        'insurance_coverages',
        'invoices',
        'nphies_evidence_reencryptions',
        'nphies_exchange_evidence',
        'nphies_practitioner_identities',
        'zatca_documents',
      ].sort(),
    );
    expect(tablesHolding('D4')).toEqual(
      expect.arrayContaining(['clinical_entries', 'customer_files']),
    );
    expect(NEVER_EXTERNAL_BY_DEFAULT).toEqual(['D3', 'D4', 'D6']);
  });

  describe('NPHIES tables (spec 020, T040)', () => {
    const isNphies = (t: string) =>
      t.startsWith('nphies_') || t === 'insurance_coverages';

    it('classifies every nphies_* table, and fails if one is added without a class', () => {
      const nphies = tables.filter(isNphies);
      expect(nphies.length).toBeGreaterThanOrEqual(27);
      expect(nphies.filter((t) => !classifyTable(t))).toEqual([]);
    });

    it('gives every NPHIES table the retention class "retain, no purge"', () => {
      const nphies = tables.filter(isNphies);
      expect(NPHIES_TABLES.slice().sort()).toEqual(nphies.slice().sort());
      expect(NPHIES_RETENTION.map((r) => r.table).sort()).toEqual(
        nphies.slice().sort(),
      );
      for (const r of NPHIES_RETENTION)
        expect(r.retention).toBe(NPHIES_RETENTION_CLASS);
      expect(NPHIES_RETENTION_CLASS).toBe('RETAIN_NO_PURGE');
      expect(NEVER_AUTO_PURGED.map((n) => n.scope).join(' ')).toMatch(/NPHIES/);
    });

    it('treats the message bytes and the member id as the strictest data (D3, D4)', () => {
      expect(classifyTable('nphies_exchange_evidence')?.classes).toEqual(
        expect.arrayContaining(['D3', 'D4']),
      );
      expect(classifyTable('insurance_coverages')?.classes).toContain('D3');
      expect(classifyTable('nphies_provider_credentials')?.classes).toContain(
        'D6',
      );
    });

    it('names a patient subject for every NPHIES table that holds health or insurance data', () => {
      for (const t of tables.filter(isNphies)) {
        const c = classifyTable(t)!;
        if (
          c.classes.some((k) => k === 'D3' || k === 'D4') &&
          t !== 'nphies_practitioner_identities'
        )
          expect({ t, subjects: c.subjects }).toEqual({
            t,
            subjects: ['patient'],
          });
      }
    });
  });
});
