/**
 * NPHIES spec 020, task T039 — submitted snapshots are immutable in the DATABASE (Principle XCVI):
 * once a claim or authorization leaves DRAFT, a snapshot column cannot change and nothing can be deleted,
 * its items cannot be added, changed or removed, and exchange evidence cannot be changed or removed.
 * The status may still move forward. The triggers are registered with the whole-clinic-removal switch.
 *
 * Synthetic data only. Needs a migrated Postgres reachable through `SeedDataSource` (`DATABASE_URL`).
 */
import { randomUUID } from 'node:crypto';
import type { DataSource } from 'typeorm';

import { SeedDataSource } from '../../../seed/data-source';
import { FINANCE_GUARD_TRIGGERS } from '../../data-governance/finance-immutable-tables';
import {
  deleteTenantRows,
  removeSyntheticNphiesRows,
} from '../test-support/nphies-test-cleanup';

const SHA = 'd'.repeat(64);

describe('NPHIES immutability — real Postgres (T039)', () => {
  let ds: DataSource;
  const suffix = randomUUID().slice(0, 8);
  const tenantIds: string[] = [];
  let payerId = '';
  let codeId = '';
  let systemId = '';
  let w: {
    tenantId: string;
    branchId: string;
    customerId: string;
    profileId: string;
    coverageId: string;
  };

  const code = async (p: Promise<unknown>) => {
    try {
      await p;
      return 'OK';
    } catch (e) {
      return (e as { code?: string }).code ?? 'ERR';
    }
  };

  const mkClaim = async (status = 'DRAFT') => {
    const [c] = await ds.query(
      `INSERT INTO nphies_claims ("tenantId", "branchId", provider_profile_id, customer_id, coverage_id, payer_id,
          environment, claim_type, identifier_system, identifier_value, episode_identifier, total_net, currency, status)
       VALUES ($1, $2, $3, $4, $5, $6, 'simulated', 'PROFESSIONAL', 'https://example.invalid/c', $7, 'EP', 100, 'SAR', $8)
       RETURNING id`,
      [
        w.tenantId,
        w.branchId,
        w.profileId,
        w.customerId,
        w.coverageId,
        payerId,
        `C-${randomUUID().slice(0, 8)}`,
        status,
      ],
    );
    return c.id as string;
  };
  const mkItem = async (claimId: string, seq = 1) => {
    const [i] = await ds.query(
      `INSERT INTO nphies_claim_items ("tenantId", claim_id, sequence, code_id, quantity, unit_price, net, currency,
          patient_invoice_identifier, service_date)
       VALUES ($1, $2, $3, $4, 1, 100, 100, 'SAR', 'INV-1', '2026-11-28') RETURNING id`,
      [w.tenantId, claimId, seq, codeId],
    );
    return i.id as string;
  };
  const mkMessage = async () => {
    const [m] = await ds.query(
      `INSERT INTO nphies_messages ("tenantId", provider_profile_id, environment, direction, event_code,
          bundle_id, message_header_id, request_sha256, state)
       VALUES ($1, $2, 'simulated', 'OUTBOUND', 'synthetic', $3, $4, $5, 'READY') RETURNING id`,
      [w.tenantId, w.profileId, randomUUID(), randomUUID(), SHA],
    );
    return m.id as string;
  };

  beforeAll(async () => {
    ds = await SeedDataSource.initialize();
    const [p] = await ds.query(
      `INSERT INTO nphies_payers (environment, licence_system, licence_value, name_en, kind)
       VALUES ('simulated', 'https://example.invalid/sys', $1, 'Synthetic payer', 'HIC') RETURNING id`,
      [`IMM-PAYER-${suffix}`],
    );
    payerId = p.id;
    const [cs] = await ds.query(
      `INSERT INTO nphies_code_systems (uri, version) VALUES ($1, '1') RETURNING id`,
      [`https://example.invalid/imm-codes-${suffix}`],
    );
    systemId = cs.id;
    const [cd] = await ds.query(
      `INSERT INTO nphies_codes (code_system_id, code) VALUES ($1, 'SYN-1') RETURNING id`,
      [cs.id],
    );
    codeId = cd.id;
    const slug = `nphies-imm-${suffix}`;
    const [t] = await ds.query(
      `INSERT INTO tenants (name, slug, contact_email, approval_status, is_active, created_at)
       VALUES ('NPHIES imm', $1, $2, 'APPROVED', true, now() at time zone 'utc') RETURNING id`,
      [slug, `${slug}@example.test`],
    );
    tenantIds.push(t.id);
    const [b] = await ds.query(
      `INSERT INTO branches (name, "tenantId") VALUES ('Main', $1) RETURNING id`,
      [t.id],
    );
    const [c] = await ds.query(
      `INSERT INTO customers ("tenantId", phone) VALUES ($1, $2) RETURNING id`,
      [
        t.id,
        `+9665${randomUUID().replace(/\D/g, '').padEnd(8, '1').slice(0, 8)}`,
      ],
    );
    const [pr] = await ds.query(
      `INSERT INTO nphies_provider_profiles ("tenantId", environment, licence_system, licence_value, display_name)
       VALUES ($1, 'simulated', 'https://example.invalid/sys', $2, 'Synthetic') RETURNING id`,
      [t.id, `IMM-${randomUUID().slice(0, 10)}`],
    );
    const [cov] = await ds.query(
      `INSERT INTO insurance_coverages ("tenantId", customer_id, payer_id, member_id_enc)
       VALUES ($1, $2, $3, 'synthetic') RETURNING id`,
      [t.id, c.id, payerId],
    );
    w = {
      tenantId: t.id,
      branchId: b.id,
      customerId: c.id,
      profileId: pr.id,
      coverageId: cov.id,
    };
  });

  afterAll(async () => {
    await removeSyntheticNphiesRows(ds, async (m) => {
      await deleteTenantRows(
        m,
        [
          'nphies_claim_items',
          'nphies_claims',
          'nphies_authorization_items',
          'nphies_authorizations',
          'nphies_message_events',
          'nphies_evidence_reencryptions',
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
      await m.query(`DELETE FROM nphies_codes WHERE code_system_id = $1`, [
        systemId,
      ]);
      await m.query(`DELETE FROM nphies_code_systems WHERE id = $1`, [
        systemId,
      ]);
      await m.query(`DELETE FROM nphies_payers WHERE id = $1`, [payerId]);
    });
    await ds.destroy();
  });

  it('every NPHIES guard trigger is registered and exists in the database', async () => {
    const nphies = FINANCE_GUARD_TRIGGERS.filter((g) =>
      g.table.startsWith('nphies_'),
    );
    expect(nphies.map((g) => g.table).sort()).toEqual(
      [
        'nphies_authorization_items',
        'nphies_authorizations',
        'nphies_claim_diagnoses',
        'nphies_claim_items',
        'nphies_claims',
        'nphies_evidence_reencryptions',
        'nphies_exchange_evidence',
        'nphies_message_events',
        'nphies_supporting_info',
      ].sort(),
    );
    for (const g of nphies) {
      const rows = await ds.query(
        `SELECT 1 FROM pg_trigger WHERE tgname = $1 AND tgrelid = $2::regclass AND NOT tgisinternal`,
        [g.trigger, g.table],
      );
      expect({ trigger: g.trigger, found: rows.length }).toEqual({
        trigger: g.trigger,
        found: 1,
      });
    }
  });

  it('a DRAFT claim can still be edited and deleted', async () => {
    const claim = await mkClaim('DRAFT');
    const item = await mkItem(claim);
    expect(
      await code(
        ds.query(`UPDATE nphies_claims SET total_net = 150 WHERE id = $1`, [
          claim,
        ]),
      ),
    ).toBe('OK');
    expect(
      await code(
        ds.query(`UPDATE nphies_claim_items SET net = 100 WHERE id = $1`, [
          item,
        ]),
      ),
    ).toBe('OK');
    expect(
      await code(
        ds.query(`DELETE FROM nphies_claim_items WHERE id = $1`, [item]),
      ),
    ).toBe('OK');
    expect(
      await code(ds.query(`DELETE FROM nphies_claims WHERE id = $1`, [claim])),
    ).toBe('OK');
  });

  it('freezing a claim (DRAFT to READY, setting the snapshot hash) is allowed, then the snapshot is frozen', async () => {
    const claim = await mkClaim('DRAFT');
    expect(
      await code(
        ds.query(
          `UPDATE nphies_claims SET status = 'READY', snapshot_sha256 = $2, snapshot_built_at = now() WHERE id = $1`,
          [claim, SHA],
        ),
      ),
    ).toBe('OK');
    // frozen columns
    for (const set of [
      `total_net = 1`,
      `identifier_value = 'changed'`,
      `pre_auth_refs = ARRAY['X']`,
      `snapshot_sha256 = '${'e'.repeat(64)}'`,
      `customer_id = customer_id, currency = 'USD'`,
    ]) {
      expect(
        await code(
          ds.query(`UPDATE nphies_claims SET ${set} WHERE id = $1`, [claim]),
        ),
      ).toBe('23514');
    }
    // allowed after the freeze: the status and the outbound message link
    const message = await mkMessage();
    expect(
      await code(
        ds.query(
          `UPDATE nphies_claims SET status = 'SUBMITTED', outbound_message_id = $2, updated_at = now() WHERE id = $1`,
          [claim, message],
        ),
      ),
    ).toBe('OK');
    expect(
      await code(ds.query(`DELETE FROM nphies_claims WHERE id = $1`, [claim])),
    ).toBe('23514');
  });

  it("a submitted claim's items cannot be added, changed or removed", async () => {
    const claim = await mkClaim('DRAFT');
    const item = await mkItem(claim, 1);
    await ds.query(`UPDATE nphies_claims SET status = 'READY' WHERE id = $1`, [
      claim,
    ]);
    expect(await code(mkItem(claim, 2))).toBe('23514');
    expect(
      await code(
        ds.query(
          `UPDATE nphies_claim_items SET net = 1, unit_price = 1 WHERE id = $1`,
          [item],
        ),
      ),
    ).toBe('23514');
    expect(
      await code(
        ds.query(`DELETE FROM nphies_claim_items WHERE id = $1`, [item]),
      ),
    ).toBe('23514');
  });

  it('authorizations are frozen the same way, including their items', async () => {
    const [a] = await ds.query(
      `INSERT INTO nphies_authorizations ("tenantId", provider_profile_id, customer_id, coverage_id, payer_id,
          environment, claim_type, identifier_system, identifier_value)
       VALUES ($1, $2, $3, $4, $5, 'simulated', 'PROFESSIONAL', 'https://example.invalid/a', $6) RETURNING id`,
      [
        w.tenantId,
        w.profileId,
        w.customerId,
        w.coverageId,
        payerId,
        `A-${randomUUID().slice(0, 8)}`,
      ],
    );
    const [item] = await ds.query(
      `INSERT INTO nphies_authorization_items ("tenantId", authorization_id, sequence, code_id, quantity, unit_price, net, currency)
       VALUES ($1, $2, 1, $3, 1, 10, 10, 'SAR') RETURNING id`,
      [w.tenantId, a.id, codeId],
    );
    await ds.query(
      `UPDATE nphies_authorizations SET status = 'READY' WHERE id = $1`,
      [a.id],
    );
    expect(
      await code(
        ds.query(
          `UPDATE nphies_authorizations SET claim_type = 'DENTAL' WHERE id = $1`,
          [a.id],
        ),
      ),
    ).toBe('23514');
    expect(
      await code(
        ds.query(
          `UPDATE nphies_authorizations SET status = 'SUBMITTED' WHERE id = $1`,
          [a.id],
        ),
      ),
    ).toBe('OK');
    expect(
      await code(
        ds.query(
          `UPDATE nphies_authorization_items SET net = 1, unit_price = 1 WHERE id = $1`,
          [item.id],
        ),
      ),
    ).toBe('23514');
    expect(
      await code(
        ds.query(`DELETE FROM nphies_authorizations WHERE id = $1`, [a.id]),
      ),
    ).toBe('23514');
  });

  it('exchange evidence cannot be changed or removed', async () => {
    const message = await mkMessage();
    const [e] = await ds.query(
      `INSERT INTO nphies_exchange_evidence ("tenantId", message_id, kind, body_enc, byte_length, sha256)
       VALUES ($1, $2, 'REQUEST', 'enc:v1:synthetic', 10, $3) RETURNING id`,
      [w.tenantId, message, SHA],
    );
    expect(
      await code(
        ds.query(
          `UPDATE nphies_exchange_evidence SET body_enc = 'enc:v1:other' WHERE id = $1`,
          [e.id],
        ),
      ),
    ).toBe('23514');
    expect(
      await code(
        ds.query(`DELETE FROM nphies_exchange_evidence WHERE id = $1`, [e.id]),
      ),
    ).toBe('23514');
  });

  it('the whole-clinic switch can remove frozen rows and restores every guard afterwards', async () => {
    const claim = await mkClaim('SUBMITTED');
    await removeSyntheticNphiesRows(ds, async (m) => {
      await m.query(`DELETE FROM nphies_claims WHERE id = $1`, [claim]);
    });
    const [{ n }] = await ds.query(
      `SELECT count(*)::int AS n FROM nphies_claims WHERE id = $1`,
      [claim],
    );
    expect(n).toBe(0);
    const [{ off }] = await ds.query(
      `SELECT count(*)::int AS off FROM pg_trigger WHERE tgname LIKE 'nphies\\_%' AND tgenabled = 'D'`,
    );
    expect(off).toBe(0);
  });
});
