import { getMetadataArgsStorage } from 'typeorm';

import { Tenant } from './Tenant';

/**
 * Regression for the CI failure on a0c5c1a: adding `trial_started_at` /
 * `trial_ends_at` to the Tenant entity made `GET /tenants/me`,
 * `GET /tenants/:id` and every other route that returns a raw `Tenant` grow
 * two fields, breaking the pinned response contract
 * (test/tenant-me-shape.e2e-spec.ts).
 *
 * The window is internal billing state owned by `TenantTrialService` (raw SQL
 * only). It must stay out of entity reads; the owner-facing view is
 * `GET /subscriptions/trial-eligibility`.
 */
describe('Tenant entity — trial window is not part of the entity read shape', () => {
  const column = (propertyName: string) =>
    getMetadataArgsStorage().columns.find(
      (c) => c.target === Tenant && c.propertyName === propertyName,
    );

  it.each(['trial_started_at', 'trial_ends_at'])(
    '%s is declared select:false',
    (prop) => {
      const col = column(prop);
      expect(col).toBeDefined();
      expect(col?.options.select).toBe(false);
    },
  );
});
