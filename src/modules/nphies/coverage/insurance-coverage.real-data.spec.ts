/**
 * NPHIES spec 020, task T034 — the `insurance_coverages` table against REAL Postgres, and the
 * additive `customers.national_id_type` column. Synthetic data only; removes everything it creates.
 * Needs a migrated Postgres reachable through `SeedDataSource` (`DATABASE_URL`).
 */
import { randomUUID } from 'node:crypto';
import type { DataSource } from 'typeorm';

import { SeedDataSource } from '../../../seed/data-source';

describe('insurance_coverages — real Postgres (T034)', () => {
  let ds: DataSource;
  const suffix = randomUUID().slice(0, 8);
  const tenantIds: string[] = [];
  const customerIds: string[] = [];
  let payerId = '';

  const mkTenant = async (tag: string) => {
    const slug = `nphies-cov-${tag}-${suffix}`;
    const [t] = await ds.query(
      `INSERT INTO tenants (name, slug, contact_email, approval_status, is_active, created_at)
       VALUES ($1, $2, $3, 'APPROVED', true, now() at time zone 'utc') RETURNING id`,
      [`NPHIES cov ${tag}`, slug, `${slug}@example.test`],
    );
    tenantIds.push(t.id);
    return t.id as string;
  };
  const phone = () =>
    `+9665${randomUUID().replace(/\D/g, '').padEnd(8, '1').slice(0, 8)}`;
  const mkCustomer = async (
    tenantId: string,
    _label: string,
    type?: string,
  ) => {
    const [c] = await ds.query(
      `INSERT INTO customers ("tenantId", phone, national_id_type)
       VALUES ($1, $2, $3) RETURNING id`,
      [tenantId, phone(), type ?? null],
    );
    customerIds.push(c.id);
    return c.id as string;
  };
  const code = async (p: Promise<unknown>) => {
    try {
      await p;
      return 'OK';
    } catch (e) {
      return (e as { code?: string }).code ?? 'ERR';
    }
  };
  const mkCoverage = (
    tenantId: string,
    customerId: string,
    extra: {
      subscriber?: string;
      status?: string;
      start?: string;
      end?: string;
    } = {},
  ) =>
    ds.query(
      `INSERT INTO insurance_coverages
         ("tenantId", customer_id, payer_id, member_id_enc, subscriber_customer_id, status, period_start, period_end)
       VALUES ($1, $2, $3, 'synthetic-member', $4, $5, $6, $7)`,
      [
        tenantId,
        customerId,
        payerId,
        extra.subscriber ?? null,
        extra.status ?? 'UNVERIFIED',
        extra.start ?? null,
        extra.end ?? null,
      ],
    );

  beforeAll(async () => {
    ds = await SeedDataSource.initialize();
    const [p] = await ds.query(
      `INSERT INTO nphies_payers (environment, licence_system, licence_value, name_en, kind)
       VALUES ('simulated', 'https://example.invalid/sys', $1, 'Synthetic payer', 'HIC') RETURNING id`,
      [`COV-PAYER-${suffix}`],
    );
    payerId = p.id;
  });

  afterAll(async () => {
    await ds.query(
      `DELETE FROM insurance_coverages WHERE "tenantId" = ANY($1)`,
      [tenantIds],
    );
    await ds.query(`DELETE FROM customers WHERE id = ANY($1)`, [customerIds]);
    await ds.query(`DELETE FROM nphies_payers WHERE id = $1`, [payerId]);
    await ds.query(`DELETE FROM tenants WHERE id = ANY($1)`, [tenantIds]);
    await ds.destroy();
  });

  it('accepts a coverage for the same tenant and defaults to UNVERIFIED / MANUAL', async () => {
    const t = await mkTenant('a');
    const c = await mkCustomer(t, 'Synthetic Patient');
    expect(await code(mkCoverage(t, c))).toBe('OK');
    const [row] = await ds.query(
      `SELECT status, source FROM insurance_coverages WHERE "tenantId" = $1`,
      [t],
    );
    expect(row).toEqual({ status: 'UNVERIFIED', source: 'MANUAL' });
  });

  it("refuses another tenant's customer as patient or as subscriber", async () => {
    const owner = await mkTenant('b');
    const other = await mkTenant('c');
    const ownersCustomer = await mkCustomer(owner, 'Owner Patient');
    const othersCustomer = await mkCustomer(other, 'Other Patient');
    expect(await code(mkCoverage(other, ownersCustomer))).toBe('23514');
    expect(
      await code(
        mkCoverage(owner, ownersCustomer, { subscriber: othersCustomer }),
      ),
    ).toBe('23514');
    expect(
      await code(
        mkCoverage(owner, ownersCustomer, { subscriber: ownersCustomer }),
      ),
    ).toBe('OK');
  });

  it('refuses an unknown status and an inverted period', async () => {
    const t = await mkTenant('d');
    const c = await mkCustomer(t, 'Period Patient');
    expect(await code(mkCoverage(t, c, { status: 'PENDING' }))).toBe('23514');
    expect(
      await code(mkCoverage(t, c, { start: '2026-12-01', end: '2026-01-01' })),
    ).toBe('23514');
    expect(
      await code(mkCoverage(t, c, { start: '2026-01-01', end: '2026-12-01' })),
    ).toBe('OK');
  });

  it('customers.national_id_type is additive, nullable and limited to the three document types', async () => {
    const t = await mkTenant('e');
    const none = await mkCustomer(t, 'No Type');
    const [row] = await ds.query(
      `SELECT national_id_type FROM customers WHERE id = $1`,
      [none],
    );
    expect(row.national_id_type).toBeNull();
    expect(await code(mkCustomer(t, 'Iqama', 'IQAMA'))).toBe('OK');
    expect(await code(mkCustomer(t, 'Bad', 'DRIVING_LICENCE'))).toBe('23514');
  });
});
