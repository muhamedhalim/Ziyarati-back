/**
 * NPHIES spec 020, task T037 — payment reconciliation and notice constraints against REAL Postgres:
 * one reconciliation per inbound MessageHeader, one notice per reconciliation, the confirmation CHECKs,
 * tenant-matched allocations, the notice-after-confirmed-receipt trigger, no foreign key to the
 * payment, refund, Tap or treasury tables, and the confirmed allocated amount per claim (R-31).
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

const SHA = 'c'.repeat(64);

describe('NPHIES reconciliation schema — real Postgres (T037)', () => {
  let ds: DataSource;
  const suffix = randomUUID().slice(0, 8);
  const tenantIds: string[] = [];
  let payerId = '';

  const code = async (p: Promise<unknown>) => {
    try {
      await p;
      return 'OK';
    } catch (e) {
      return (e as { code?: string }).code ?? 'ERR';
    }
  };

  interface World {
    tenantId: string;
    branchId: string;
    customerId: string;
    profileId: string;
    coverageId: string;
  }
  const mkWorld = async (tag: string): Promise<World> => {
    const slug = `nphies-rec-${tag}-${suffix}`;
    const [t] = await ds.query(
      `INSERT INTO tenants (name, slug, contact_email, approval_status, is_active, created_at)
       VALUES ($1, $2, $3, 'APPROVED', true, now() at time zone 'utc') RETURNING id`,
      [`NPHIES rec ${tag}`, slug, `${slug}@example.test`],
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
    const [p] = await ds.query(
      `INSERT INTO nphies_provider_profiles ("tenantId", environment, licence_system, licence_value, display_name)
       VALUES ($1, 'simulated', 'https://example.invalid/sys', $2, 'Synthetic') RETURNING id`,
      [t.id, `REC-${randomUUID().slice(0, 10)}`],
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
  const mkMessage = async (w: World) => {
    const [m] = await ds.query(
      `INSERT INTO nphies_messages ("tenantId", provider_profile_id, environment, direction, event_code,
          bundle_id, message_header_id, request_sha256, state)
       VALUES ($1, $2, 'simulated', 'INBOUND', 'synthetic', $3, $4, $5, 'DELIVERED') RETURNING id`,
      [w.tenantId, w.profileId, randomUUID(), randomUUID(), SHA],
    );
    return m.id as string;
  };
  const mkClaim = async (w: World) => {
    const [c] = await ds.query(
      `INSERT INTO nphies_claims ("tenantId", "branchId", provider_profile_id, customer_id, coverage_id, payer_id,
          environment, claim_type, identifier_system, identifier_value, episode_identifier, total_net, currency)
       VALUES ($1, $2, $3, $4, $5, $6, 'simulated', 'PROFESSIONAL', 'https://example.invalid/c', $7, 'EP', 100, 'SAR')
       RETURNING id`,
      [
        w.tenantId,
        w.branchId,
        w.profileId,
        w.customerId,
        w.coverageId,
        payerId,
        `C-${randomUUID().slice(0, 8)}`,
      ],
    );
    return c.id as string;
  };
  const mkRecon = async (
    w: World,
    over: {
      message?: string;
      status?: string;
      received?: number | null;
      confirmer?: string | null;
      note?: string | null;
      resolution?: string | null;
      resolver?: string | null;
    } = {},
  ) => {
    const message = over.message ?? (await mkMessage(w));
    const status = over.status ?? 'RECEIVED';
    const confirmed =
      status.startsWith('RECEIPT_') || status.startsWith('NOTICE_');
    const [r] = await ds.query(
      `INSERT INTO nphies_payment_reconciliations
         ("tenantId", provider_profile_id, payer_id, inbound_message_id, environment, payment_amount, currency,
          status, received_amount, bank_receipt_confirmed_by_user_id, confirmed_at, confirmation_note,
          mismatch_resolution, resolved_by_user_id, resolved_at)
       VALUES ($1, $2, $3, $4, 'simulated', 100, 'SAR', $5, $6, $7, $8, $9, $10, $11, $12)
       RETURNING id`,
      [
        w.tenantId,
        w.profileId,
        payerId,
        message,
        status,
        over.received === undefined ? (confirmed ? 100 : null) : over.received,
        over.confirmer === undefined
          ? confirmed
            ? randomUUID()
            : null
          : over.confirmer,
        confirmed ? new Date() : null,
        over.note ?? null,
        over.resolution ?? null,
        over.resolver ?? null,
        over.resolver ? new Date() : null,
      ],
    );
    return r.id as string;
  };

  beforeAll(async () => {
    ds = await SeedDataSource.initialize();
    const [p] = await ds.query(
      `INSERT INTO nphies_payers (environment, licence_system, licence_value, name_en, kind)
       VALUES ('simulated', 'https://example.invalid/sys', $1, 'Synthetic payer', 'HIC') RETURNING id`,
      [`REC-PAYER-${suffix}`],
    );
    payerId = p.id;
  });

  afterAll(async () => {
    await removeSyntheticNphiesRows(ds, async (m) => {
      await deleteTenantRows(
        m,
        [
          'nphies_payment_notices',
          'nphies_reconciliation_allocations',
          'nphies_payment_reconciliations',
          'nphies_claims',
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
      await m.query(`DELETE FROM nphies_payers WHERE id = $1`, [payerId]);
    });
    await ds.destroy();
  });

  it('allows one reconciliation per inbound MessageHeader (replay is idempotent)', async () => {
    const w = await mkWorld('r1');
    const message = await mkMessage(w);
    expect(await code(mkRecon(w, { message }))).toBe('OK');
    expect(await code(mkRecon(w, { message }))).toBe('23505');
  });

  it('a second advice with the same payment identifier is allowed (flagged by the service, not refused)', async () => {
    const w = await mkWorld('r2');
    const ins = async () =>
      ds.query(
        `INSERT INTO nphies_payment_reconciliations ("tenantId", provider_profile_id, payer_id, inbound_message_id,
            environment, payment_identifier, payment_amount, currency)
         VALUES ($1, $2, $3, $4, 'simulated', 'PAY-DUP', 100, 'SAR')`,
        [w.tenantId, w.profileId, payerId, await mkMessage(w)],
      );
    expect(await code(ins())).toBe('OK');
    expect(await code(ins())).toBe('OK');
  });

  it('a confirmed receipt needs the confirming user and the received amount, and an exact receipt equals the payment', async () => {
    const w = await mkWorld('r3');
    expect(
      await code(mkRecon(w, { status: 'RECEIPT_CONFIRMED', received: null })),
    ).toBe('23514');
    expect(
      await code(mkRecon(w, { status: 'RECEIPT_CONFIRMED', confirmer: null })),
    ).toBe('23514');
    expect(
      await code(mkRecon(w, { status: 'RECEIPT_CONFIRMED', received: 90 })),
    ).toBe('23514');
    expect(
      await code(mkRecon(w, { status: 'RECEIPT_CONFIRMED', received: 100 })),
    ).toBe('OK');
  });

  it('a confirmed receipt with a difference needs a different amount and a note', async () => {
    const w = await mkWorld('r4');
    const status = 'RECEIPT_CONFIRMED_WITH_DIFFERENCE';
    expect(await code(mkRecon(w, { status, received: 90 }))).toBe('23514');
    expect(
      await code(mkRecon(w, { status, received: 100, note: 'same amount' })),
    ).toBe('23514');
    expect(
      await code(
        mkRecon(w, { status, received: 90, note: 'bank fee deducted' }),
      ),
    ).toBe('OK');
  });

  it('a resolved mismatch needs the resolving user, and only the defined resolutions', async () => {
    const w = await mkWorld('r5');
    expect(await code(mkRecon(w, { resolution: 'ACCEPTED_WITH_REASON' }))).toBe(
      '23514',
    );
    expect(
      await code(
        mkRecon(w, {
          resolution: 'ACCEPTED_WITH_REASON',
          resolver: randomUUID(),
        }),
      ),
    ).toBe('OK');
    expect(
      await code(mkRecon(w, { resolution: 'IGNORE', resolver: randomUUID() })),
    ).toBe('23514');
  });

  it("an allocation cannot point at another tenant's claim and is unique per line", async () => {
    const a = await mkWorld('a1');
    const b = await mkWorld('a2');
    const recon = await mkRecon(a);
    const claimA = await mkClaim(a);
    const claimB = await mkClaim(b);
    const alloc = (claim: string, seq: number | null = null) =>
      ds.query(
        `INSERT INTO nphies_reconciliation_allocations ("tenantId", reconciliation_id, claim_id, claim_item_sequence, amount, currency)
         VALUES ($1, $2, $3, $4, 40, 'SAR')`,
        [a.tenantId, recon, claim, seq],
      );
    expect(await code(alloc(claimB))).toBe('23503');
    expect(await code(alloc(claimA))).toBe('OK');
    expect(await code(alloc(claimA))).toBe('23505');
    expect(await code(alloc(claimA, 1))).toBe('OK');
  });

  it('derives the confirmed allocated amount per claim from RECEIPT_CONFIRMED reconciliations only (R-31)', async () => {
    const w = await mkWorld('d1');
    const claim = await mkClaim(w);
    const confirmed = await mkRecon(w, { status: 'RECEIPT_CONFIRMED' });
    const pending = await mkRecon(w, { status: 'ALLOCATED' });
    const mismatch = await mkRecon(w, { status: 'MISMATCH' });
    for (const [recon, amount] of [
      [confirmed, 60],
      [pending, 25],
      [mismatch, 15],
    ] as const) {
      await ds.query(
        `INSERT INTO nphies_reconciliation_allocations ("tenantId", reconciliation_id, claim_id, amount, currency)
         VALUES ($1, $2, $3, $4, 'SAR')`,
        [w.tenantId, recon, claim, amount],
      );
    }
    const [row] = await ds.query(
      `SELECT COALESCE(SUM(a.amount), 0)::numeric AS confirmed
         FROM nphies_reconciliation_allocations a
         JOIN nphies_payment_reconciliations r ON r.id = a.reconciliation_id AND r."tenantId" = a."tenantId"
        WHERE a."tenantId" = $1 AND a.claim_id = $2 AND r.status = 'RECEIPT_CONFIRMED'`,
      [w.tenantId, claim],
    );
    expect(Number(row.confirmed)).toBe(60);
  });

  it('one notice per reconciliation, and it can be sent only after a confirmed receipt without a difference', async () => {
    const w = await mkWorld('n1');
    const notice = (recon: string, status = 'DRAFT') =>
      ds.query(
        `INSERT INTO nphies_payment_notices ("tenantId", reconciliation_id, amount, currency, status)
         VALUES ($1, $2, 100, 'SAR', $3)`,
        [w.tenantId, recon, status],
      );
    const received = await mkRecon(w, { status: 'ALLOCATED' });
    const confirmed = await mkRecon(w, { status: 'RECEIPT_CONFIRMED' });
    const withDifference = await mkRecon(w, {
      status: 'RECEIPT_CONFIRMED_WITH_DIFFERENCE',
      received: 90,
      note: 'bank fee',
    });
    expect(await code(notice(received))).toBe('OK'); // a draft is always allowed
    expect(await code(notice(received))).toBe('23505'); // one per reconciliation
    expect(
      await code(notice(await mkRecon(w, { status: 'ALLOCATED' }), 'SENT')),
    ).toBe('23514');
    expect(await code(notice(withDifference, 'SENT'))).toBe('23514');
    expect(await code(notice(confirmed, 'SENT'))).toBe('OK');
  });

  it('has no foreign key to payments, refunds, transactions, Tap settlement or treasury tables', async () => {
    const rows = await ds.query(
      `SELECT DISTINCT cl.relname AS source, rf.relname AS target
         FROM pg_constraint c
         JOIN pg_class cl ON cl.oid = c.conrelid
         JOIN pg_class rf ON rf.oid = c.confrelid
        WHERE c.contype = 'f'
          AND cl.relname IN ('nphies_payment_reconciliations','nphies_reconciliation_allocations','nphies_payment_notices')`,
    );
    const targets = rows.map((r: { target: string }) => r.target);
    for (const forbidden of [
      'payments',
      'refunds',
      'transactions',
      'settlements',
      'settlement_items',
      'payment_links',
      'merchant_accounts',
    ]) {
      expect(targets).not.toContain(forbidden);
    }
    expect(targets.filter((t: string) => t.startsWith('treasury_'))).toEqual(
      [],
    );
  });
});
