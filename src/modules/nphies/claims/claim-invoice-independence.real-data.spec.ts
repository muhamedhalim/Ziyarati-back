/**
 * NPHIES spec 020, task T129 (FIN-CHK010, XCV): invoice status and claim status are INDEPENDENT. A PAID invoice never
 * changes a claim, and no claim outcome (adjudicated, rejected, cancelled, error) changes an invoice or a payment.
 * Real Postgres, synthetic data only, everything created is removed.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';

import {
  claimResponseBundle,
  taskResponseBundle,
} from '../test-support/authorization-fixtures';
import { ClaimHarness, ClaimWorld } from '../test-support/claim-harness';

describe('NPHIES claim and invoice independence (T129) — real Postgres', () => {
  const H = new ClaimHarness();
  let A: ClaimWorld;

  const invoiceFor = async (appointmentId: string, status: string) => {
    const [inv] = await H.ds.query(
      `INSERT INTO invoices ("tenantId","branchId","customerId","appointmentId", invoice_number, currency,
                             total_amount, subtotal_amount, status, source, issued_at, balance_due)
       VALUES ($1,$2,$3,$4,$5,'SAR',100,100,$6,'VISIT', now(), $7) RETURNING id`,
      [
        A.tenant,
        A.branch,
        A.customer,
        appointmentId,
        `INV-${randomUUID().slice(0, 8)}`,
        status,
        status === 'PAID' ? 0 : 100,
      ],
    );
    return inv.id as string;
  };
  const paymentFor = async (invoiceId: string, appointmentId: string) =>
    (
      await H.ds.query(
        `INSERT INTO payments ("tenantId","branchId","invoiceId","appointmentId", amount, refunded_amount, platform_fee, status, purpose, currency, paid_at, created_at)
         VALUES ($1,$2,$3,$4,100,0,0,'PAID','BOOKING','SAR', now(), now()) RETURNING id`,
        [A.tenant, A.branch, invoiceId, appointmentId],
      )
    )[0].id as string;
  const money = async (invoiceId: string) => ({
    invoice: (
      await H.ds.query(
        `SELECT status, total_amount::text, balance_due::text, paid_at FROM invoices WHERE id = $1`,
        [invoiceId],
      )
    )[0],
    payments: await H.ds.query(
      `SELECT id, status, amount::text, refunded_amount::text FROM payments WHERE "invoiceId" = $1 ORDER BY id`,
      [invoiceId],
    ),
  });
  const claimOn = async (appointmentId: string) => {
    const { claim } = await H.claims.create(
      A.tenant,
      H.USER,
      {
        appointmentId,
        coverageId: A.coverage,
        claimType: 'PROFESSIONAL',
        diagnosisCodeIds: [A.diagnosisId],
      },
      randomUUID(),
    );
    await H.claims.submit(A.tenant, H.USER, claim.id);
    return claim.id;
  };

  beforeAll(async () => {
    await H.start();
    A = await H.mkWorld('ind', 'SYNTH-IDENTITY-5200000001');
  });
  beforeEach(() => H.gateway.reset());
  afterAll(async () => {
    await H.stop();
  });

  it('a PAID invoice never changes the claim: not its status, not its snapshot, not its message', async () => {
    const appt = await H.appointment(A, 1);
    const claimId = await claimOn(appt.id);
    const before = await H.rowOf(claimId);
    const messages = await H.messageCount(A.tenant);
    const invoiceId = await invoiceFor(appt.id, 'PAID');
    await paymentFor(invoiceId, appt.id);
    await H.claims.refresh(A.tenant, claimId);
    const view = await H.claims.get(A.tenant, claimId);
    expect(view.status).toBe('SUBMITTED');
    expect(await H.rowOf(claimId)).toEqual(before);
    expect(await H.messageCount(A.tenant)).toBe(messages);
    expect(view.items[0].patientShareCollected).toBe(0);
  });

  it('every claim outcome leaves the invoice and its payments exactly as they were', async () => {
    const appt = await H.appointment(A, 3);
    const invoiceId = await invoiceFor(appt.id, 'PAID');
    await paymentFor(invoiceId, appt.id);
    const frozen = await money(invoiceId);
    const invoicesBefore = await H.ds.query(
      `SELECT count(*)::int AS n FROM invoices WHERE "tenantId" = $1`,
      [A.tenant],
    );

    const outcomes: Array<[string, Parameters<typeof claimResponseBundle>[1]]> =
      [
        [
          'ADJUDICATED',
          {
            outcome: 'complete',
            decision: 'SYNTH-APPROVED',
            itemSequences: [1],
          },
        ],
        [
          'ADJUDICATED',
          {
            outcome: 'complete',
            decision: 'SYNTH-REJECTED',
            itemSequences: [1],
          },
        ],
        ['PARTIALLY_PROCESSED', { outcome: 'partial', itemSequences: [1] }],
        ['PENDING_AT_PAYER', { outcome: 'queued' }],
        ['ERROR', { outcome: 'error', errorCode: 'SYNTH-BUSINESS-ERROR' }],
      ];
    for (const [expected, response] of outcomes) {
      const a = await H.appointment(A, 1);
      const claimId = await claimOn(a.id);
      H.gateway.script('claim-request', {
        kind: 'BODY',
        body: (h: string) =>
          claimResponseBundle(h, { ...response, forClaim: true }),
      });
      await H.driveMessage(A.tenant, (await H.messageOf(claimId)).id);
      expect((await H.claims.get(A.tenant, claimId)).status).toBe(expected);
    }
    expect(await money(invoiceId)).toEqual(frozen);
    // the appointment's own invoice and payments were never touched by any of the claims above
    expect(
      await H.ds.query(
        `SELECT count(*)::int AS n FROM invoices WHERE "tenantId" = $1`,
        [A.tenant],
      ),
    ).toEqual(invoicesBefore);
  });

  it('a cancelled claim, and a refund or void of the invoice, are independent in both directions', async () => {
    const appt = await H.appointment(A, 1);
    const invoiceId = await invoiceFor(appt.id, 'OPEN');
    const claimId = await claimOn(appt.id);
    H.gateway.script('claim-request', {
      kind: 'BODY',
      body: (h: string) =>
        claimResponseBundle(h, {
          outcome: 'complete',
          decision: 'SYNTH-APPROVED',
          itemSequences: [1],
          forClaim: true,
        }),
    });
    await H.driveMessage(A.tenant, (await H.messageOf(claimId)).id);
    expect((await H.claims.get(A.tenant, claimId)).status).toBe('ADJUDICATED');

    // invoice direction: pay it, void another, refund: the claim stays ADJUDICATED
    await paymentFor(invoiceId, appt.id);
    await H.ds.query(
      `UPDATE invoices SET status = 'PAID', balance_due = 0, paid_at = now() WHERE id = $1`,
      [invoiceId],
    );
    await H.ds.query(
      `UPDATE payments SET status = 'REFUNDED', refunded_amount = 100 WHERE "invoiceId" = $1`,
      [invoiceId],
    );
    await H.ds.query(`UPDATE invoices SET status = 'VOID' WHERE id = $1`, [
      invoiceId,
    ]);
    expect((await H.claims.get(A.tenant, claimId)).status).toBe('ADJUDICATED');

    // claim direction: the invoice as it is now does not move when the claim is cancelled
    const invoiceBefore = await money(invoiceId);
    H.gateway.script('cancel-request', {
      kind: 'BODY',
      body: (h: string) => taskResponseBundle(h, { status: 'completed' }),
    });
    await H.claims.cancel(A.tenant, H.USER, claimId, randomUUID());
    const cancel = (
      await H.ds.query(
        `SELECT id FROM nphies_messages WHERE "tenantId" = $1 AND event_code = 'cancel-request' AND focal_identifier_value = $2`,
        [A.tenant, (await H.rowOf(claimId)).identifier_value],
      )
    )[0];
    await H.driveMessage(A.tenant, cancel.id);
    expect((await H.claims.get(A.tenant, claimId)).status).toBe('CANCELLED');
    expect(await money(invoiceId)).toEqual(invoiceBefore);
  });

  it('the claim code never reads or writes an invoice, a payment or a refund (static guard)', async () => {
    const dir = path.join(__dirname);
    const files = fs
      .readdirSync(dir)
      .filter((f) => f.endsWith('.ts') && !f.endsWith('.spec.ts'));
    expect(files.length).toBeGreaterThan(3);
    for (const f of files) {
      const text = fs
        .readFileSync(path.join(dir, f), 'utf8')
        .split('\n')
        .filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l))
        .join('\n');
      expect(text).not.toMatch(
        /\b(?:FROM|UPDATE|INTO|JOIN)\s+(?:invoices|invoice_items|payments|refunds|settlements|transactions)\b/i,
      );
    }
  });
});
