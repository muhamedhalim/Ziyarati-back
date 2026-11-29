/**
 * NPHIES spec 020, task T164 (quickstart Q12; Principle XCV; owner decision 3): after reconciliation, confirmation and the
 * PaymentNotice there are ZERO rows in `payments`, `refunds` or treasury, the collected-revenue totals are unchanged, and the
 * Tap `payment_reconciliation_exceptions` table is untouched - including after a PARTIAL settlement. The static half of this
 * rule (no NPHIES source may import or name the payment ledger) is `financial-separation.spec.ts`.
 */
import { randomUUID } from 'node:crypto';

import { queryCollectedRevenueTotals } from '../../payments/collected-revenue.sql';
import { claimResponseBundle } from '../test-support/authorization-fixtures';
import { ClaimHarness, ClaimWorld } from '../test-support/claim-harness';
import { reconciliationBundle } from '../test-support/reconciliation-fixtures';

const MONEY_TABLES: Array<[string, string]> = [
  ['payments', '"tenantId"'],
  ['refunds', '"tenantId"'],
  ['treasury_accounts', '"tenantId"'],
  ['treasury_movements', '"tenantId"'],
  ['treasury_adjustments', '"tenantId"'],
  ['treasury_movement_matches', '"tenantId"'],
  ['payment_reconciliation_exceptions', 'tenant_id'],
];

describe('NPHIES financial separation — real Postgres (T164, XCV)', () => {
  const H = new ClaimHarness();
  let A: ClaimWorld;
  const counts = async (): Promise<Record<string, number>> => {
    const out: Record<string, number> = {};
    for (const [table, col] of MONEY_TABLES) {
      out[table] = Number(
        (
          await H.ds.query(
            `SELECT count(*)::int AS n FROM ${table} WHERE ${col} = $1`,
            [A.tenant],
          )
        )[0].n,
      );
    }
    return out;
  };
  const totals = () =>
    queryCollectedRevenueTotals(H.ds, { tenantId: A.tenant, currency: 'SAR' });
  const invoices = async () =>
    JSON.stringify(
      await H.ds.query(
        `SELECT id, status, total_amount::text FROM invoices WHERE "tenantId" = $1 ORDER BY id`,
        [A.tenant],
      ),
    );

  let before!: {
    counts: Record<string, number>;
    totals: unknown;
    invoices: string;
  };
  let afterFull!: {
    counts: Record<string, number>;
    totals: unknown;
    invoices: string;
  };
  let afterPartial!: {
    counts: Record<string, number>;
    totals: unknown;
    invoices: string;
  };

  const claim = async (n: number) => {
    const appt = await H.appointment(A, n);
    const { claim: c } = await H.claims.create(
      A.tenant,
      H.USER,
      {
        appointmentId: appt.id,
        coverageId: A.coverage,
        claimType: 'PROFESSIONAL',
        diagnosisCodeIds: [A.diagnosisId],
        practitionerIdentityIds: [A.practitioner],
      },
      randomUUID(),
    );
    await H.claims.submit(A.tenant, H.USER, c.id);
    H.gateway.script('claim-request', {
      kind: 'BODY',
      body: (h: string) =>
        claimResponseBundle(h, {
          outcome: 'complete',
          decision: 'SYNTH-APPROVED',
          itemSequences: Array.from({ length: n }, (_, i) => i + 1),
          forClaim: true,
        }),
    });
    await H.driveMessage(A.tenant, (await H.messageOf(c.id)).id);
    const row = await H.rowOf(c.id);
    return {
      id: c.id as string,
      ident: {
        system: row.identifier_system as string,
        value: row.identifier_value as string,
      },
    };
  };
  const advise = async (
    c: Awaited<ReturnType<typeof claim>>,
    amount: number,
  ) => {
    const b = reconciliationBundle({
      seed: `fs-${randomUUID()}`,
      amount,
      details: [{ claimIdentifier: c.ident, amount }],
      payerLicence: A.payerLicence,
    });
    const r = (await H.reconciliations.applyInbound(
      A.tenant,
      A.profile,
      'simulated',
      b.bytes,
    )) as { reconciliationId: string };
    return r.reconciliationId;
  };

  beforeAll(async () => {
    await H.start();
    A = await H.mkWorld('fs', 'SYNTH-IDENTITY-9000000001');
    before = {
      counts: await counts(),
      totals: await totals(),
      invoices: await invoices(),
    };

    // a complete flow: advice -> allocated -> confirmed -> notice -> acknowledged -> the claim is SETTLED
    const full = await claim(1);
    const r1 = await advise(full, 80);
    await H.reconciliations.confirmReceipt(A.tenant, H.USER, r1, {
      receivedAmount: 80,
    });
    const notice = await H.notices.send(A.tenant, H.USER, r1);
    await H.driveMessage(A.tenant, notice.outboundMessageId as string);
    expect((await H.rowOf(full.id)).status).toBe('SETTLED');
    afterFull = {
      counts: await counts(),
      totals: await totals(),
      invoices: await invoices(),
    };

    // a PARTIAL settlement: payable 160, only 80 confirmed
    const partial = await claim(2);
    const r2 = await advise(partial, 80);
    await H.reconciliations.confirmReceipt(A.tenant, H.USER, r2, {
      receivedAmount: 80,
    });
    await H.notices.send(A.tenant, H.USER, r2);
    expect((await H.rowOf(partial.id)).status).toBe('PARTIALLY_SETTLED');
    afterPartial = {
      counts: await counts(),
      totals: await totals(),
      invoices: await invoices(),
    };
  });
  afterAll(async () => {
    await H.stop();
  });

  it('there are zero rows in payments, refunds and the treasury tables after reconciliation, confirmation and notice', () => {
    for (const [table] of MONEY_TABLES.slice(0, 6)) {
      expect(afterFull.counts[table]).toBe(0);
      expect(afterPartial.counts[table]).toBe(0);
    }
    expect(afterFull.counts).toEqual(before.counts);
  });

  it('the collected-revenue totals (NET_COLLECTED_SQL, the one definition) are unchanged', () => {
    expect(afterFull.totals).toEqual(before.totals);
    expect(afterPartial.totals).toEqual(before.totals);
    expect(afterPartial.totals).toMatchObject({
      grossCollections: 0,
      collectedRevenue: 0,
    });
  });

  it('the Tap payment_reconciliation_exceptions table is untouched', () => {
    expect(afterFull.counts.payment_reconciliation_exceptions).toBe(
      before.counts.payment_reconciliation_exceptions,
    );
    expect(afterPartial.counts.payment_reconciliation_exceptions).toBe(
      before.counts.payment_reconciliation_exceptions,
    );
  });

  it('after a PARTIAL settlement nothing moved either, and the invoices are exactly as they were (claim and invoice stay independent)', async () => {
    expect(afterPartial.counts).toEqual(before.counts);
    expect(afterPartial.invoices).toBe(before.invoices);
    const st = await H.ds.query(
      `SELECT status FROM nphies_claims WHERE "tenantId" = $1 ORDER BY created_at`,
      [A.tenant],
    );
    expect(st.map((r: { status: string }) => r.status)).toEqual([
      'SETTLED',
      'PARTIALLY_SETTLED',
    ]);
  });
});
