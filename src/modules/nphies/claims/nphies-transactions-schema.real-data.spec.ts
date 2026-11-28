/**
 * NPHIES spec 020, task T036 — the transaction tables' constraints against REAL Postgres:
 * `Claim.identifier` uniqueness per tenant and environment, the item `net` CHECK, many-to-many
 * `preAuthRef`, a reissued adjudication as a new row, a `partial` outcome stored with no decision,
 * the business-state values, and tenant isolation (composite FK and customer/branch trigger).
 *
 * Synthetic data only; removes everything it creates. Needs a migrated Postgres reachable through
 * `SeedDataSource` (`DATABASE_URL`).
 */
import { randomUUID } from 'node:crypto';
import type { DataSource } from 'typeorm';

import { SeedDataSource } from '../../../seed/data-source';
import {
  deleteTenantRows,
  removeSyntheticNphiesRows,
} from '../test-support/nphies-test-cleanup';

const SHA = 'b'.repeat(64);
const SYS = 'https://example.invalid/claim-id';

interface World {
  tenantId: string;
  branchId: string;
  customerId: string;
  profileId: string;
  coverageId: string;
}

describe('NPHIES transaction schema — real Postgres (T036)', () => {
  let ds: DataSource;
  const suffix = randomUUID().slice(0, 8);
  const tenantIds: string[] = [];
  const payerIds: string[] = [];
  const systemIds: string[] = [];
  let payerId = '';
  let codeId = '';

  const phone = () =>
    `+9665${randomUUID().replace(/\D/g, '').padEnd(8, '1').slice(0, 8)}`;
  const code = async (p: Promise<unknown>) => {
    try {
      await p;
      return 'OK';
    } catch (e) {
      return (e as { code?: string }).code ?? 'ERR';
    }
  };

  const mkWorld = async (tag: string, env = 'simulated'): Promise<World> => {
    const slug = `nphies-trx-${tag}-${suffix}`;
    const [t] = await ds.query(
      `INSERT INTO tenants (name, slug, contact_email, approval_status, is_active, created_at)
       VALUES ($1, $2, $3, 'APPROVED', true, now() at time zone 'utc') RETURNING id`,
      [`NPHIES trx ${tag}`, slug, `${slug}@example.test`],
    );
    tenantIds.push(t.id);
    const [b] = await ds.query(
      `INSERT INTO branches (name, "tenantId") VALUES ('Main', $1) RETURNING id`,
      [t.id],
    );
    const [c] = await ds.query(
      `INSERT INTO customers ("tenantId", phone) VALUES ($1, $2) RETURNING id`,
      [t.id, phone()],
    );
    const [p] = await ds.query(
      `INSERT INTO nphies_provider_profiles ("tenantId", environment, licence_system, licence_value, display_name)
       VALUES ($1, $2, 'https://example.invalid/sys', $3, 'Synthetic') RETURNING id`,
      [t.id, env, `TRX-${randomUUID().slice(0, 10)}`],
    );
    const [cov] = await ds.query(
      `INSERT INTO insurance_coverages ("tenantId", customer_id, payer_id, member_id_enc)
       VALUES ($1, $2, $3, 'synthetic') RETURNING id`,
      [t.id, c.id, payerId],
    );
    return {
      tenantId: t.id,
      branchId: b.id,
      customerId: c.id,
      profileId: p.id,
      coverageId: cov.id,
    };
  };

  const mkClaim = async (
    w: World,
    over: {
      env?: string;
      id?: string;
      status?: string;
      customerId?: string;
      branchId?: string;
      refs?: string[];
      tenantId?: string;
    } = {},
  ) => {
    const [row] = await ds.query(
      `INSERT INTO nphies_claims
         ("tenantId", "branchId", provider_profile_id, customer_id, coverage_id, payer_id, environment,
          claim_type, identifier_system, identifier_value, episode_identifier, pre_auth_refs,
          total_net, currency, status)
       VALUES ($1, $2, $3, $4, $5, $6, $7, 'PROFESSIONAL', $8, $9, 'EP-1', $10, 100, 'SAR', $11)
       RETURNING id`,
      [
        over.tenantId ?? w.tenantId,
        over.branchId ?? w.branchId,
        w.profileId,
        over.customerId ?? w.customerId,
        w.coverageId,
        payerId,
        over.env ?? 'simulated',
        SYS,
        over.id ?? `CLM-${randomUUID().slice(0, 10)}`,
        over.refs ?? [],
        over.status ?? 'DRAFT',
      ],
    );
    return row.id as string;
  };
  const mkItem = (
    w: World,
    claimId: string,
    o: {
      net: number;
      seq?: number;
      invoiceId?: string | null;
      tenantId?: string;
    } = { net: 100 },
  ) =>
    ds.query(
      `INSERT INTO nphies_claim_items
         ("tenantId", claim_id, sequence, code_id, quantity, unit_price, factor, tax, net, currency,
          patient_invoice_identifier, service_date)
       VALUES ($1, $2, $3, $4, 2, 50, 1, 0, $5, 'SAR', $6, '2026-11-28')`,
      [
        o.tenantId ?? w.tenantId,
        claimId,
        o.seq ?? 1,
        codeId,
        o.net,
        o.invoiceId === null ? null : (o.invoiceId ?? 'INV-1'),
      ],
    );
  const mkMessage = async (w: World) => {
    const [m] = await ds.query(
      `INSERT INTO nphies_messages ("tenantId", provider_profile_id, environment, direction, event_code,
          bundle_id, message_header_id, request_sha256, state)
       VALUES ($1, $2, 'simulated', 'INBOUND', 'synthetic', $3, $4, $5, 'DELIVERED') RETURNING id`,
      [w.tenantId, w.profileId, randomUUID(), randomUUID(), SHA],
    );
    return m.id as string;
  };
  const mkAdjudication = (
    w: World,
    messageId: string,
    claimId: string,
    outcome: string,
    decision: string | null,
  ) =>
    ds.query(
      `INSERT INTO nphies_adjudications ("tenantId", subject_type, subject_id, inbound_message_id,
          processing_outcome, adjudication_decision)
       VALUES ($1, 'CLAIM', $2, $3, $4, $5)`,
      [w.tenantId, claimId, messageId, outcome, decision],
    );

  beforeAll(async () => {
    ds = await SeedDataSource.initialize();
    const [p] = await ds.query(
      `INSERT INTO nphies_payers (environment, licence_system, licence_value, name_en, kind)
       VALUES ('simulated', 'https://example.invalid/sys', $1, 'Synthetic payer', 'HIC') RETURNING id`,
      [`TRX-PAYER-${suffix}`],
    );
    payerId = p.id;
    payerIds.push(payerId);
    const [cs] = await ds.query(
      `INSERT INTO nphies_code_systems (uri, version) VALUES ($1, '1') RETURNING id`,
      [`https://example.invalid/trx-codes-${suffix}`],
    );
    systemIds.push(cs.id);
    const [cd] = await ds.query(
      `INSERT INTO nphies_codes (code_system_id, code) VALUES ($1, 'SYN-1') RETURNING id`,
      [cs.id],
    );
    codeId = cd.id;
  });

  afterAll(async () => {
    await removeSyntheticNphiesRows(ds, async (m) => {
      await deleteTenantRows(
        m,
        [
          'nphies_adjudication_items',
          'nphies_adjudications',
          'nphies_communications',
          'nphies_supporting_info',
          'nphies_claim_diagnoses',
          'nphies_claim_items',
          'nphies_claims',
          'nphies_authorization_items',
          'nphies_authorizations',
          'nphies_eligibility_checks',
          'nphies_message_events',
          'nphies_exchange_evidence',
          'nphies_messages',
          'insurance_coverages',
          'nphies_provider_profiles',
          'customers',
          'branches',
        ],
        tenantIds,
      );
      await m.query(`DELETE FROM tenants WHERE id = ANY($1)`, [tenantIds]);
      await m.query(`DELETE FROM nphies_codes WHERE code_system_id = ANY($1)`, [
        systemIds,
      ]);
      await m.query(`DELETE FROM nphies_code_systems WHERE id = ANY($1)`, [
        systemIds,
      ]);
      await m.query(`DELETE FROM nphies_payers WHERE id = ANY($1)`, [payerIds]);
    });
    await ds.destroy();
  });

  describe('claims', () => {
    it('Claim.identifier is unique per tenant and environment, and free elsewhere', async () => {
      const a = await mkWorld('c1');
      const b = await mkWorld('c2');
      const id = `CLM-DUP-${suffix}`;
      expect(await code(mkClaim(a, { id }))).toBe('OK');
      expect(await code(mkClaim(a, { id }))).toBe('23505');
      expect(await code(mkClaim(a, { id, env: 'oba' }))).toBe('OK');
      expect(await code(mkClaim(b, { id }))).toBe('OK');
    });

    it('supports many-to-many preAuthRef as an array', async () => {
      const w = await mkWorld('c3');
      const claim = await mkClaim(w, { refs: ['PA-1', 'PA-2'] });
      const [row] = await ds.query(
        `SELECT pre_auth_refs FROM nphies_claims WHERE id = $1`,
        [claim],
      );
      expect(row.pre_auth_refs).toEqual(['PA-1', 'PA-2']);
    });

    it('accepts the revision-2 business states and refuses an unknown one', async () => {
      const w = await mkWorld('c4');
      for (const status of [
        'PARTIALLY_PROCESSED',
        'STALLED',
        'PARTIALLY_SETTLED',
        'PAYMENT_ADVISED',
        'SETTLED',
        'NULLIFIED',
      ]) {
        expect(await code(mkClaim(w, { status }))).toBe('OK');
      }
      expect(await code(mkClaim(w, { status: 'DONE' }))).toBe('23514');
    });

    it("refuses another tenant's customer or branch (trigger) and an unknown claim type", async () => {
      const a = await mkWorld('c5');
      const b = await mkWorld('c6');
      expect(await code(mkClaim(a, { customerId: b.customerId }))).toBe(
        '23514',
      );
      expect(await code(mkClaim(a, { branchId: b.branchId }))).toBe('23514');
      expect(
        await code(
          ds.query(
            `UPDATE nphies_claims SET claim_type = 'INSTITUTIONAL' WHERE id = $1`,
            [await mkClaim(a)],
          ),
        ),
      ).toBe('23514');
    });
  });

  describe('claim items', () => {
    it('net must equal (quantity x unit price) x factor + tax', async () => {
      const w = await mkWorld('i1');
      const claim = await mkClaim(w);
      expect(await code(mkItem(w, claim, { net: 100, seq: 1 }))).toBe('OK');
      expect(await code(mkItem(w, claim, { net: 99, seq: 2 }))).toBe('23514');
      expect(await code(mkItem(w, claim, { net: 100, seq: 1 }))).toBe('23505');
    });

    it('the patient invoice identifier is mandatory and the item cannot cross tenants', async () => {
      const a = await mkWorld('i2');
      const b = await mkWorld('i3');
      const claim = await mkClaim(a);
      expect(await code(mkItem(a, claim, { net: 100, invoiceId: null }))).toBe(
        '23502',
      );
      expect(
        await code(mkItem(b, claim, { net: 100, tenantId: b.tenantId })),
      ).toBe('23503');
    });
  });

  describe('authorizations', () => {
    it('are unique per identifier, carry the restatement chain, and never take claim-only states', async () => {
      const w = await mkWorld('a1');
      const ins = (status: string, identifier: string, version = 1) =>
        ds.query(
          `INSERT INTO nphies_authorizations ("tenantId", provider_profile_id, customer_id, coverage_id, payer_id,
              environment, version_no, claim_type, identifier_system, identifier_value, status)
           VALUES ($1, $2, $3, $4, $5, 'simulated', $6, 'DENTAL', $7, $8, $9)`,
          [
            w.tenantId,
            w.profileId,
            w.customerId,
            w.coverageId,
            payerId,
            version,
            SYS,
            identifier,
            status,
          ],
        );
      expect(await code(ins('DRAFT', 'PA-ID-1'))).toBe('OK');
      expect(await code(ins('DRAFT', 'PA-ID-1', 2))).toBe('23505');
      expect(await code(ins('SETTLED', 'PA-ID-2'))).toBe('23514');
      expect(await code(ins('STALLED', 'PA-ID-3'))).toBe('OK');
      expect(await code(ins('DRAFT', 'PA-ID-4', 0))).toBe('23514');
    });
  });

  describe('adjudications', () => {
    it('stores a partial outcome with no decision, and refuses a decision on anything but complete', async () => {
      const w = await mkWorld('d1');
      const claim = await mkClaim(w);
      const msg = await mkMessage(w);
      expect(await code(mkAdjudication(w, msg, claim, 'partial', null))).toBe(
        'OK',
      );
      expect(
        await code(mkAdjudication(w, msg, claim, 'partial', 'APPROVED')),
      ).toBe('23514');
      expect(
        await code(mkAdjudication(w, msg, claim, 'queued', 'REJECTED')),
      ).toBe('23514');
      expect(
        await code(mkAdjudication(w, msg, claim, 'complete', 'APPROVED')),
      ).toBe('OK');
    });

    it('a reissued response is a new row for the same subject', async () => {
      const w = await mkWorld('d2');
      const claim = await mkClaim(w);
      const m1 = await mkMessage(w);
      const m2 = await mkMessage(w);
      await mkAdjudication(w, m1, claim, 'complete', 'APPROVED');
      await mkAdjudication(w, m2, claim, 'complete', 'PARTIALLY_APPROVED');
      const [{ n }] = await ds.query(
        `SELECT count(*)::int AS n FROM nphies_adjudications WHERE subject_id = $1`,
        [claim],
      );
      expect(n).toBe(2);
    });

    it('item amounts use value for approved-quantity and are unique per item and category', async () => {
      const w = await mkWorld('d3');
      const claim = await mkClaim(w);
      const msg = await mkMessage(w);
      await mkAdjudication(w, msg, claim, 'complete', 'APPROVED');
      const [adj] = await ds.query(
        `SELECT id FROM nphies_adjudications WHERE "tenantId" = $1`,
        [w.tenantId],
      );
      const ins = (
        category: string,
        amount: number | null,
        value: number | null,
      ) =>
        ds.query(
          `INSERT INTO nphies_adjudication_items ("tenantId", adjudication_id, item_sequence, category, amount, value)
           VALUES ($1, $2, 1, $3, $4, $5)`,
          [w.tenantId, adj.id, category, amount, value],
        );
      expect(await code(ins('benefit', 80, null))).toBe('OK');
      expect(await code(ins('approved-quantity', null, 2))).toBe('OK');
      expect(await code(ins('benefit', 80, null))).toBe('23505');
      expect(await code(ins('tax', null, null))).toBe('23514');
    });
  });

  describe('eligibility checks and communications', () => {
    it("an eligibility check cannot take another tenant's customer and only the defined purposes", async () => {
      const a = await mkWorld('e1');
      const b = await mkWorld('e2');
      const ins = (customerId: string, purpose: string) =>
        ds.query(
          `INSERT INTO nphies_eligibility_checks ("tenantId", provider_profile_id, customer_id, payer_id,
              environment, purpose, service_date)
           VALUES ($1, $2, $3, $4, 'simulated', $5, '2026-11-28')`,
          [a.tenantId, a.profileId, customerId, payerId, purpose],
        );
      expect(await code(ins(a.customerId, 'benefits'))).toBe('OK');
      expect(await code(ins(a.customerId, 'poll'))).toBe('23514');
      expect(await code(ins(b.customerId, 'benefits'))).toBe('23514');
    });

    it('a communication accepts only defined directions and subjects', async () => {
      const w = await mkWorld('m1');
      const ins = (direction: string, about: string) =>
        ds.query(
          `INSERT INTO nphies_communications ("tenantId", direction, about_type, about_id, payer_id)
           VALUES ($1, $2, $3, $4, $5)`,
          [w.tenantId, direction, about, randomUUID(), payerId],
        );
      expect(await code(ins('INBOUND_REQUEST', 'CLAIM'))).toBe('OK');
      expect(await code(ins('OUTBOUND', 'AUTHORIZATION'))).toBe('OK');
      expect(await code(ins('SIDEWAYS', 'CLAIM'))).toBe('23514');
    });
  });
});
