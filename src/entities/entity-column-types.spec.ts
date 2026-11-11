import { loadEntityMetadata } from '../modules/data-governance/entity-metadata.test-util';

/**
 * Regression: a `@Column()` typed `string | null` (no explicit `type`) emits
 * `design:type` = Object and TypeORM refuses to build metadata
 * ("Data type "Object" in "Tenant.logo_url" is not supported by "postgres""),
 * which broke `migration:run` in CI. Building the real metadata is the check.
 */
describe('entity column types', () => {
  it('builds metadata for every entity without an unsupported column type', async () => {
    await expect(loadEntityMetadata()).resolves.toEqual(expect.any(Array));
  });

  it('maps tenants.logo_url to a nullable varchar', async () => {
    const metas = await loadEntityMetadata();
    const col = metas
      .find((m) => m.tableName === 'tenants')
      ?.columns.find((c) => c.propertyName === 'logo_url');
    expect(col?.type).toBe('varchar');
    expect(col?.isNullable).toBe(true);
  });
});
