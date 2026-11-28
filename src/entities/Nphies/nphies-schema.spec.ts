import { loadEntityMetadata } from '../../modules/data-governance/entity-metadata.test-util';

/**
 * NPHIES spec 020, task T042 — schema rules asserted on the real entity metadata.
 *
 * - Every `nphies_*` table that is tenant data has a NON-NULL `tenantId` foreign key to `tenants`.
 * - The platform registry tables carry no tenant column (data-model A1, A2).
 * - Every tenant FK is `ON DELETE RESTRICT`, so a tenant cannot be removed under live records.
 *
 * The migrations' behaviour (up, down, up) is verified separately by `scripts/verify-migrations.ts`.
 */
const REGISTRY_TABLES = new Set([
  'nphies_payers',
  'nphies_code_systems',
  'nphies_codes',
]);

/**
 * Tables that belong to a tenant only through their parent row (the parent carries the tenant FK).
 * Kept explicit so a new child table must be named here on purpose.
 */
const CHILD_TABLES_OF_TENANT_PARENT = new Set<string>([]);

describe('NPHIES schema (spec 020, T042)', () => {
  let nphies: Awaited<ReturnType<typeof loadEntityMetadata>>;

  beforeAll(async () => {
    const all = await loadEntityMetadata();
    nphies = all.filter(
      (m) =>
        m.tableName.startsWith('nphies_') ||
        m.tableName === 'insurance_coverages',
    );
  });

  it('finds the NPHIES tables', () => {
    expect(nphies.length).toBeGreaterThan(0);
  });

  it('registry tables have no tenant column', () => {
    for (const m of nphies.filter((x) => REGISTRY_TABLES.has(x.tableName))) {
      expect(m.columns.map((c) => c.databaseName)).not.toContain('tenantId');
    }
  });

  it('every other NPHIES table has a non-null tenantId FK to tenants, ON DELETE RESTRICT', () => {
    const tenantTables = nphies.filter(
      (m) =>
        !REGISTRY_TABLES.has(m.tableName) &&
        !CHILD_TABLES_OF_TENANT_PARENT.has(m.tableName),
    );
    for (const m of tenantTables) {
      const col = m.columns.find((c) => c.databaseName === 'tenantId');
      expect({ table: m.tableName, hasTenant: !!col }).toEqual({
        table: m.tableName,
        hasTenant: true,
      });
      expect({ table: m.tableName, nullable: col!.isNullable }).toEqual({
        table: m.tableName,
        nullable: false,
      });
      const fk = m.foreignKeys.find(
        (f) => f.columnNames.length === 1 && f.columnNames[0] === 'tenantId',
      );
      expect({ table: m.tableName, fk: fk?.referencedTablePath }).toEqual({
        table: m.tableName,
        fk: 'tenants',
      });
      expect({ table: m.tableName, onDelete: fk?.onDelete }).toEqual({
        table: m.tableName,
        onDelete: 'RESTRICT',
      });
    }
  });
});
