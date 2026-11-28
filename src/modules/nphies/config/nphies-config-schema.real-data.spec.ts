/**
 * NPHIES spec 020, tasks T031, T032 and T033 — the configuration tables' constraints, checked against
 * REAL Postgres (the database refuses what the services must also refuse).
 *
 * All data is synthetic. It creates two throwaway tenants and removes everything it made in `afterAll`.
 * Like the other `*.real-data.spec.ts` files it needs a migrated Postgres reachable through
 * `SeedDataSource` (`DATABASE_URL`) and never touches a shared database on its own.
 */
import { randomUUID } from 'node:crypto';
import type { DataSource } from 'typeorm';

import { SeedDataSource } from '../../../seed/data-source';

const LIC_SYSTEM = 'https://example.invalid/synthetic-licence-system';

describe('NPHIES configuration schema — real Postgres (T031–T033)', () => {
  let ds: DataSource;
  const suffix = randomUUID().slice(0, 8);
  let tenantA = '';
  let tenantB = '';
  let branchA1 = '';
  let branchA2 = '';
  const profileIds: string[] = [];
  const payerIds: string[] = [];
  const codeSystemIds: string[] = [];
  const tenantIds: string[] = [];

  const mkTenant = async (tag: string): Promise<string> => {
    const slug = `nphies-cfg-${tag}-${suffix}`;
    const [t] = await ds.query(
      `INSERT INTO tenants (name, slug, contact_email, approval_status, is_active, created_at)
       VALUES ($1, $2, $3, 'APPROVED', true, now() at time zone 'utc') RETURNING id`,
      [`NPHIES cfg ${tag}`, slug, `${slug}@example.test`],
    );
    tenantIds.push(t.id);
    return t.id;
  };
  const mkBranch = async (tenantId: string, name: string): Promise<string> => {
    const [b] = await ds.query(
      `INSERT INTO branches (name, "tenantId") VALUES ($1, $2) RETURNING id`,
      [name, tenantId],
    );
    return b.id;
  };
  const mkProfile = async (
    tenantId: string,
    opts: { env?: string; branchId?: string | null; lic?: string } = {},
  ): Promise<string> => {
    const [p] = await ds.query(
      `INSERT INTO nphies_provider_profiles
         ("tenantId", "branchId", environment, licence_system, licence_value, display_name)
       VALUES ($1, $2, $3, $4, $5, 'Synthetic clinic') RETURNING id`,
      [
        tenantId,
        opts.branchId ?? null,
        opts.env ?? 'simulated',
        LIC_SYSTEM,
        opts.lic ?? `LIC-${randomUUID().slice(0, 8)}`,
      ],
    );
    profileIds.push(p.id);
    return p.id;
  };
  const mkCredential = (
    tenantId: string,
    profileId: string,
    env: string,
    state: string,
    extra: Record<string, unknown> = {},
  ) =>
    ds.query(
      `INSERT INTO nphies_provider_credentials
         ("tenantId", provider_profile_id, environment, state, private_key_enc, certificate_chain_enc)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [
        tenantId,
        profileId,
        env,
        state,
        extra.key === undefined ? 'enc:v1:synthetic' : extra.key,
        extra.chain === undefined ? 'enc:v1:synthetic' : extra.chain,
      ],
    );
  const code = async (p: Promise<unknown>) => {
    try {
      await p;
      return 'OK';
    } catch (e) {
      return (e as { code?: string }).code ?? 'ERR';
    }
  };

  beforeAll(async () => {
    ds = await SeedDataSource.initialize();
    tenantA = await mkTenant('a');
    tenantB = await mkTenant('b');
    branchA1 = await mkBranch(tenantA, 'A1');
    branchA2 = await mkBranch(tenantA, 'A2');
  });

  afterAll(async () => {
    // children first; every row here belongs to one of the two synthetic tenants
    const ids = tenantIds;
    await ds.query(
      `DELETE FROM nphies_code_mappings WHERE "tenantId" = ANY($1)`,
      [ids],
    );
    await ds.query(
      `DELETE FROM nphies_practitioner_identities WHERE "tenantId" = ANY($1)`,
      [ids],
    );
    await ds.query(
      `DELETE FROM nphies_tenant_payers WHERE "tenantId" = ANY($1)`,
      [ids],
    );
    await ds.query(
      `DELETE FROM nphies_provider_credentials WHERE "tenantId" = ANY($1)`,
      [ids],
    );
    await ds.query(
      `DELETE FROM nphies_provider_profiles WHERE "tenantId" = ANY($1)`,
      [ids],
    );
    if (payerIds.length)
      await ds.query(`DELETE FROM nphies_payers WHERE id = ANY($1)`, [
        payerIds,
      ]);
    if (codeSystemIds.length)
      await ds.query(`DELETE FROM nphies_code_systems WHERE id = ANY($1)`, [
        codeSystemIds,
      ]);
    await ds.query(`DELETE FROM branches WHERE "tenantId" = ANY($1)`, [ids]);
    await ds.query(`DELETE FROM tenants WHERE id = ANY($1)`, [ids]);
    await ds.destroy();
  });

  describe('T031 provider profile', () => {
    it('production_enabled defaults to false and status to DRAFT', async () => {
      const id = await mkProfile(tenantA, { env: 'oba' });
      const [row] = await ds.query(
        `SELECT production_enabled, status FROM nphies_provider_profiles WHERE id = $1`,
        [id],
      );
      expect(row).toEqual({ production_enabled: false, status: 'DRAFT' });
    });

    it('is unique per tenant and environment at tenant level', async () => {
      await mkProfile(tenantA, { env: 'production' });
      expect(await code(mkProfile(tenantA, { env: 'production' }))).toBe(
        '23505',
      );
    });

    it('is unique per tenant, environment and branch at branch level, and branches are independent', async () => {
      await mkProfile(tenantB, { env: 'oba', branchId: null });
      const tenantBBranch = await mkBranch(tenantB, 'B1');
      await mkProfile(tenantB, { env: 'simulated', branchId: tenantBBranch });
      expect(
        await code(
          mkProfile(tenantB, { env: 'simulated', branchId: tenantBBranch }),
        ),
      ).toBe('23505');
      await mkProfile(tenantA, { env: 'simulated', branchId: branchA1 });
      await mkProfile(tenantA, { env: 'simulated', branchId: branchA2 });
    });

    it('the same licence cannot be registered twice in one environment, even by another tenant', async () => {
      const lic = `LIC-DUP-${suffix}`;
      await mkProfile(tenantA, { env: 'simulated', lic });
      expect(await code(mkProfile(tenantB, { env: 'simulated', lic }))).toBe(
        '23505',
      );
    });

    it('refuses an unknown environment and an unknown status', async () => {
      expect(await code(mkProfile(tenantA, { env: 'staging' }))).toBe('23514');
      const id = await mkProfile(tenantB, { env: 'production' });
      expect(
        await code(
          ds.query(
            `UPDATE nphies_provider_profiles SET status = 'LIVE' WHERE id = $1`,
            [id],
          ),
        ),
      ).toBe('23514');
    });
  });

  describe('T032 provider credential', () => {
    it('allows one ACTIVE credential per profile and refuses a second at the database', async () => {
      const t = await mkTenant('c1');
      const profile = await mkProfile(t, { env: 'simulated' });
      expect(await code(mkCredential(t, profile, 'simulated', 'ACTIVE'))).toBe(
        'OK',
      );
      expect(await code(mkCredential(t, profile, 'simulated', 'ACTIVE'))).toBe(
        '23505',
      );
      expect(await code(mkCredential(t, profile, 'simulated', 'PENDING'))).toBe(
        'OK',
      );
      expect(await code(mkCredential(t, profile, 'simulated', 'RETIRED'))).toBe(
        'OK',
      );
    });

    it('refuses a credential whose environment differs from its profile', async () => {
      const t = await mkTenant('c2');
      const profile = await mkProfile(t, { env: 'oba' });
      expect(
        await code(mkCredential(t, profile, 'production', 'PENDING')),
      ).toBe('23514');
      expect(await code(mkCredential(t, profile, 'oba', 'PENDING'))).toBe('OK');
    });

    it("refuses to point at another tenant's profile (tenant-matched composite FK)", async () => {
      const owner = await mkTenant('c3');
      const other = await mkTenant('c4');
      const profileOfOwner = await mkProfile(owner, { env: 'oba' });
      expect(
        await code(mkCredential(other, profileOfOwner, 'oba', 'PENDING')),
      ).toBe('23503');
      expect(
        await code(mkCredential(owner, profileOfOwner, 'oba', 'PENDING')),
      ).toBe('OK');
    });

    it('a REVOKED credential cannot keep key material', async () => {
      const t = await mkTenant('c5');
      const profile = await mkProfile(t, { env: 'production' });
      expect(
        await code(mkCredential(t, profile, 'production', 'REVOKED')),
      ).toBe('23514');
      expect(
        await code(
          mkCredential(t, profile, 'production', 'REVOKED', {
            key: null,
            chain: null,
          }),
        ),
      ).toBe('OK');
    });
  });

  describe('T033 tenant payers, practitioner identities and code mappings', () => {
    let payerId = '';
    let codeId = '';

    beforeAll(async () => {
      const [payer] = await ds.query(
        `INSERT INTO nphies_payers (environment, licence_system, licence_value, name_en, kind)
         VALUES ('simulated', $1, $2, 'Synthetic payer', 'HIC') RETURNING id`,
        [LIC_SYSTEM, `PAYER-${suffix}`],
      );
      payerId = payer.id;
      payerIds.push(payerId);
      const [cs] = await ds.query(
        `INSERT INTO nphies_code_systems (uri, version) VALUES ($1, $2) RETURNING id`,
        [`https://example.invalid/synthetic-code-system-${suffix}`, '1'],
      );
      codeSystemIds.push(cs.id);
      const [cd] = await ds.query(
        `INSERT INTO nphies_codes (code_system_id, code) VALUES ($1, 'SYN-1') RETURNING id`,
        [cs.id],
      );
      codeId = cd.id;
    });

    it('a tenant payer is unique per profile and payer, and cannot cross tenants', async () => {
      const owner = await mkTenant('p1');
      const other = await mkTenant('p2');
      const profile = await mkProfile(owner, { env: 'simulated' });
      const [payer2] = await ds.query(
        `INSERT INTO nphies_payers (environment, licence_system, licence_value, name_en, kind)
         VALUES ('simulated', $1, $2, 'Synthetic payer 2', 'HIC') RETURNING id`,
        [LIC_SYSTEM, `PAYER2-${suffix}`],
      );
      payerIds.push(payer2.id);
      const ins = (tenant: string, payer: string) =>
        ds.query(
          `INSERT INTO nphies_tenant_payers ("tenantId", provider_profile_id, payer_id) VALUES ($1, $2, $3)`,
          [tenant, profile, payer],
        );
      expect(await code(ins(owner, payerId))).toBe('OK');
      expect(await code(ins(owner, payerId))).toBe('23505');
      // a different payer isolates the foreign-key check from the unique index
      expect(await code(ins(other, payer2.id))).toBe('23503');
    });

    it('a practitioner identity is unique per tenant and staff profile and refers to it by id only', async () => {
      const t = await mkTenant('p3');
      const staff = randomUUID(); // no foreign key: a plain id
      const ins = () =>
        ds.query(
          `INSERT INTO nphies_practitioner_identities ("tenantId", staff_profile_id) VALUES ($1, $2)`,
          [t, staff],
        );
      expect(await code(ins())).toBe('OK');
      expect(await code(ins())).toBe('23505');
    });

    it('a code mapping accepts only the internal claim types and is unique per service, type and code', async () => {
      const t = await mkTenant('p4');
      const service = randomUUID();
      const ins = (type: string) =>
        ds.query(
          `INSERT INTO nphies_code_mappings ("tenantId", service_id, code_id, claim_type) VALUES ($1, $2, $3, $4)`,
          [t, service, codeId, type],
        );
      expect(await code(ins('PROFESSIONAL'))).toBe('OK');
      expect(await code(ins('PROFESSIONAL'))).toBe('23505');
      expect(await code(ins('DENTAL'))).toBe('OK');
      expect(await code(ins('oral'))).toBe('23514');
    });
  });
});
