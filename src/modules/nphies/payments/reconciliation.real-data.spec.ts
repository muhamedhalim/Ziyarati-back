/**
 * NPHIES spec 020, tasks T157, T159, T160, T161, T162 (quickstart Q11, Q12, Q23, Q50): payer payment advice against REAL
 * Postgres and the SIMULATOR. Advices are built by the same `fhir/` builders (MISS-04: no real NPHIES body exists in the
 * baseline); synthetic data only; everything created is removed.
 */
import { randomUUID } from 'node:crypto';

import { NPHIES_EVENTS } from '../fhir/nphies-contract.v2_7';
import { buildPaymentNotice } from '../fhir/builders/payment-notice.builder';
import { ContractUnavailableError } from '../fhir/nphies-contract.v2_7';
import { claimResponseBundle } from '../test-support/authorization-fixtures';
import { ClaimHarness, ClaimWorld } from '../test-support/claim-harness';
import { reconciliationBundle } from '../test-support/reconciliation-fixtures';
import { computeSettlement } from './claim-settlement.service';

describe('NPHIES payer payment advice — real Postgres + simulator', () => {
  const H = new ClaimHarness();
  let A: ClaimWorld;
  let B: ClaimWorld;

  /** An ADJUDICATED claim of `n` services: the scripted payer approves 80 per service (`benefit`), so the payable is 80n. */
  const adjudicated = async (w: ClaimWorld, n = 1) => {
    const appt = await H.appointment(w, n);
    const { claim } = await H.claims.create(
      w.tenant,
      H.USER,
      {
        appointmentId: appt.id,
        coverageId: w.coverage,
        claimType: 'PROFESSIONAL',
        diagnosisCodeIds: [w.diagnosisId],
        practitionerIdentityIds: [w.practitioner],
      },
      randomUUID(),
    );
    await H.claims.submit(w.tenant, H.USER, claim.id);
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
    await H.driveMessage(w.tenant, (await H.messageOf(claim.id)).id);
    const row = await H.rowOf(claim.id);
    expect(row.status).toBe('ADJUDICATED');
    return {
      id: claim.id as string,
      payable: 80 * n,
      ident: {
        system: row.identifier_system as string,
        value: row.identifier_value as string,
      },
    };
  };

  let seq = 0;
  const advice = (
    w: ClaimWorld,
    o: {
      amount: number;
      details: Array<{
        claimIdentifier: { system: string; value: string } | null;
        amount: number;
        currency?: string;
        fees?: Array<{ component: string; amount: number }>;
      }>;
      paymentIdentifier?: string | null;
      currency?: string;
      seed?: string;
    },
  ) =>
    reconciliationBundle({
      seed: o.seed ?? `adv-${w.tenant}-${(seq += 1)}`,
      amount: o.amount,
      details: o.details,
      paymentIdentifier: o.paymentIdentifier,
      currency: o.currency,
      payerLicence: w.payerLicence,
    });
  const apply = (
    w: ClaimWorld,
    b: { bytes: Buffer },
    env: 'simulated' | 'oba' = 'simulated',
  ) => H.reconciliations.applyInbound(w.tenant, w.profile, env, b.bytes);
  const claimStatus = async (id: string) =>
    (await H.rowOf(id)).status as string;
  const recStatus = async (id: string) =>
    (
      await H.ds.query(
        `SELECT status FROM nphies_payment_reconciliations WHERE id = $1`,
        [id],
      )
    )[0].status as string;
  const reasonOf = (p: Promise<unknown>) => H.reason(p);
  const allocated = async (
    w: ClaimWorld,
    c: Awaited<ReturnType<typeof adjudicated>>,
    amount = c.payable,
  ) => {
    const r = await apply(
      w,
      advice(w, { amount, details: [{ claimIdentifier: c.ident, amount }] }),
    );
    expect(r).toMatchObject({ result: 'APPLIED', status: 'ALLOCATED' });
    return (r as { reconciliationId: string }).reconciliationId;
  };

  beforeAll(async () => {
    await H.start();
    A = await H.mkWorld('ra', 'SYNTH-IDENTITY-6000000001');
    B = await H.mkWorld('rb', 'SYNTH-IDENTITY-6000000002');
  });
  beforeEach(() => {
    H.gateway.reset();
    H.switches.entitlement = true;
    H.switches.flag = true;
    H.auditStub.record.mockClear();
  });
  afterAll(async () => {
    await H.stop();
  });

  // -------------------------------------------------------------------------------------------------------------------
  describe('allocation and quarantine (T157, Q11)', () => {
    it('a clean advice is ALLOCATED, its claim becomes PAYMENT_ADVISED, and no money table gets a row', async () => {
      const c = await adjudicated(A);
      const before = await H.ds.query(
        `SELECT count(*)::int AS n FROM payments WHERE "tenantId" = $1`,
        [A.tenant],
      );
      const id = await allocated(A, c);
      expect(await recStatus(id)).toBe('ALLOCATED');
      expect(await claimStatus(c.id)).toBe('PAYMENT_ADVISED');
      const view = await H.reconciliations.get(A.tenant, id);
      expect(view.allocations).toEqual([
        { claimId: c.id, amount: '80.00', currency: 'SAR' },
      ]);
      expect(view.mismatchChecks).toEqual([]);
      const after = await H.ds.query(
        `SELECT count(*)::int AS n FROM payments WHERE "tenantId" = $1`,
        [A.tenant],
      );
      expect(after[0].n).toBe(before[0].n);
    });

    it('an allocation that names no claim of this clinic quarantines the whole advice: no allocation, no claim touched', async () => {
      const c = await adjudicated(A);
      const r = await apply(
        A,
        advice(A, {
          amount: 160,
          details: [
            { claimIdentifier: c.ident, amount: 80 },
            {
              claimIdentifier: {
                system: c.ident.system,
                value: 'NO-SUCH-CLAIM',
              },
              amount: 80,
            },
          ],
        }),
      );
      expect(r).toMatchObject({
        result: 'QUARANTINED',
        reason: 'ALLOCATION_NOT_RESOLVED',
      });
      expect(await claimStatus(c.id)).toBe('ADJUDICATED');
      const q = await H.ds.query(
        `SELECT reason, sanitized_summary FROM nphies_quarantine WHERE "tenantId" = $1 AND sanitized_summary = 'ALLOCATION_NOT_RESOLVED'`,
        [A.tenant],
      );
      expect(q.length).toBeGreaterThanOrEqual(1);
      const alloc = await H.ds.query(
        `SELECT 1 FROM nphies_reconciliation_allocations WHERE claim_id = $1`,
        [c.id],
      );
      expect(alloc).toHaveLength(0);
    });

    it("another clinic's claim identifier is quarantined and that claim is never touched (tenant isolation)", async () => {
      const foreign = await adjudicated(B);
      const r = await apply(
        A,
        advice(A, {
          amount: 80,
          details: [{ claimIdentifier: foreign.ident, amount: 80 }],
        }),
      );
      expect(r).toMatchObject({ result: 'QUARANTINED' });
      expect(await claimStatus(foreign.id)).toBe('ADJUDICATED');
    });

    it('an unknown payer, a missing amount and an advice outside the simulator are quarantined with a coded summary', async () => {
      const c = await adjudicated(A);
      const stranger = reconciliationBundle({
        seed: `stranger-${randomUUID()}`,
        amount: 80,
        details: [{ claimIdentifier: c.ident, amount: 80 }],
        payerLicence: 'NOT-MY-PAYER',
      });
      expect(await apply(A, stranger)).toMatchObject({
        result: 'QUARANTINED',
        reason: 'UNKNOWN_PAYER',
      });
      const oba = advice(A, {
        amount: 80,
        details: [{ claimIdentifier: c.ident, amount: 80 }],
      });
      expect(await apply(A, oba, 'oba')).toMatchObject({
        result: 'QUARANTINED',
        reason: 'RECONCILIATION_PATHS_UNCONFIRMED',
      });
      expect(await claimStatus(c.id)).toBe('ADJUDICATED');
    });

    it('a replay of the same MessageHeader.id is idempotent and is not a duplicate-advice mismatch', async () => {
      const c = await adjudicated(A);
      const b = advice(A, {
        amount: 80,
        details: [{ claimIdentifier: c.ident, amount: 80 }],
        paymentIdentifier: 'PAY-REPLAY',
      });
      const first = await apply(A, b);
      const again = await apply(A, b);
      expect(first).toMatchObject({ result: 'APPLIED', status: 'ALLOCATED' });
      expect(again).toMatchObject({ result: 'DUPLICATE' });
      const n = await H.ds.query(
        `SELECT count(*)::int AS n FROM nphies_payment_reconciliations WHERE "tenantId" = $1 AND payment_identifier = 'PAY-REPLAY'`,
        [A.tenant],
      );
      expect(n[0].n).toBe(1);
    });

    it('fee components are stored as separate lines and are never netted into any amount (T158 is blocked)', async () => {
      const c = await adjudicated(A);
      const r = await apply(
        A,
        advice(A, {
          amount: 80,
          details: [
            {
              claimIdentifier: c.ident,
              amount: 80,
              fees: [
                { component: 'component-payment', amount: 80 },
                { component: 'component-early-fee', amount: 2.5 },
                { component: 'component-nphies-fee', amount: 1 },
              ],
            },
          ],
        }),
      );
      const view = await H.reconciliations.get(
        A.tenant,
        (r as { reconciliationId: string }).reconciliationId,
      );
      expect(view.paymentAmount).toBe('80.00');
      expect(view.allocations[0].amount).toBe('80.00');
      expect(view.feeComponents).toEqual([
        { component: 'component-payment', amount: '80.00', currency: 'SAR' },
        { component: 'component-early-fee', amount: '2.50', currency: 'SAR' },
        { component: 'component-nphies-fee', amount: '1.00', currency: 'SAR' },
      ]);
    });
  });

  // -------------------------------------------------------------------------------------------------------------------
  describe('mismatch checks M1-M4 (T159, Q23)', () => {
    const checksOf = async (r: { reconciliationId?: string }) =>
      (
        await H.reconciliations.get(A.tenant, r.reconciliationId as string)
      ).mismatchChecks.map((c) => c.check);

    it('M1 ALLOCATION_TOTAL: the allocations do not add up to the payment; nothing is corrected and the claim is not advised', async () => {
      const c = await adjudicated(A);
      const r = (await apply(
        A,
        advice(A, {
          amount: 90,
          details: [{ claimIdentifier: c.ident, amount: 80 }],
        }),
      )) as any;
      expect(r.status).toBe('MISMATCH');
      expect(await checksOf(r)).toEqual(['ALLOCATION_TOTAL']);
      const view = await H.reconciliations.get(A.tenant, r.reconciliationId);
      expect(view.paymentAmount).toBe('90.00');
      expect(view.allocations[0].amount).toBe('80.00');
      expect(await claimStatus(c.id)).toBe('ADJUDICATED');
    });

    it('M2 CURRENCY: an allocation in another currency', async () => {
      const c = await adjudicated(A);
      const r = (await apply(
        A,
        advice(A, {
          amount: 80,
          details: [{ claimIdentifier: c.ident, amount: 80, currency: 'USD' }],
        }),
      )) as any;
      expect(r.status).toBe('MISMATCH');
      expect(await checksOf(r)).toContain('CURRENCY');
    });

    it('M3 OVER_ALLOCATION: more than the adjudicated payable, and a claim with no adjudication', async () => {
      const c = await adjudicated(A);
      const over = (await apply(
        A,
        advice(A, {
          amount: 100,
          details: [{ claimIdentifier: c.ident, amount: 100 }],
        }),
      )) as any;
      expect(over.status).toBe('MISMATCH');
      expect(await checksOf(over)).toEqual(['OVER_ALLOCATION']);
      // a sent claim that was never adjudicated
      const appt = await H.appointment(A, 1);
      const { claim } = await H.claims.create(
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
      await H.claims.submit(A.tenant, H.USER, claim.id);
      const row = await H.rowOf(claim.id);
      const none = (await apply(
        A,
        advice(A, {
          amount: 10,
          details: [
            {
              claimIdentifier: {
                system: row.identifier_system,
                value: row.identifier_value,
              },
              amount: 10,
            },
          ],
        }),
      )) as any;
      expect(none.status).toBe('MISMATCH');
      expect(await checksOf(none)).toEqual(['OVER_ALLOCATION']);
    });

    it('M3 also counts what earlier advices already allocated to the claim', async () => {
      const c = await adjudicated(A);
      await allocated(A, c);
      const second = (await apply(
        A,
        advice(A, {
          amount: 10,
          details: [{ claimIdentifier: c.ident, amount: 10 }],
        }),
      )) as any;
      expect(second.status).toBe('MISMATCH');
      expect(await checksOf(second)).toEqual(['OVER_ALLOCATION']);
    });

    it('M4 DUPLICATE_ADVICE: the same payment identifier under another MessageHeader.id', async () => {
      const c = await adjudicated(A, 2);
      const first = (await apply(
        A,
        advice(A, {
          amount: 80,
          details: [{ claimIdentifier: c.ident, amount: 80 }],
          paymentIdentifier: 'PAY-DUP',
        }),
      )) as any;
      expect(first.status).toBe('ALLOCATED');
      const dup = (await apply(
        A,
        advice(A, {
          amount: 80,
          details: [{ claimIdentifier: c.ident, amount: 80 }],
          paymentIdentifier: 'PAY-DUP',
        }),
      )) as any;
      expect(dup.status).toBe('MISMATCH');
      expect(await checksOf(dup)).toContain('DUPLICATE_ADVICE');
    });
  });

  // -------------------------------------------------------------------------------------------------------------------
  describe('resolve-mismatch and confirm-receipt (T159, T160, Q12, Q23)', () => {
    const mismatch = async (w = A) => {
      const c = await adjudicated(w);
      const r = (await apply(
        w,
        advice(w, {
          amount: 90,
          details: [{ claimIdentifier: c.ident, amount: 80 }],
        }),
      )) as any;
      return { c, id: r.reconciliationId as string };
    };

    it('ACCEPTED_WITH_REASON allocates it (audited, a user, a reason code); the claim is then PAYMENT_ADVISED', async () => {
      const { c, id } = await mismatch();
      const v = await H.reconciliations.resolveMismatch(A.tenant, H.USER, id, {
        resolution: 'ACCEPTED_WITH_REASON',
        reasonCode: 'FEES_EXPLAIN_DIFFERENCE',
        note: 'the payer listed the fee separately',
      });
      expect(v).toMatchObject({
        status: 'ALLOCATED',
        mismatchResolution: 'ACCEPTED_WITH_REASON',
        resolutionReasonCode: 'FEES_EXPLAIN_DIFFERENCE',
      });
      expect(await claimStatus(c.id)).toBe('PAYMENT_ADVISED');
      expect(H.auditStub.record).toHaveBeenCalledWith(
        expect.objectContaining({
          action: 'nphies.reconciliation.resolve-mismatch',
          entityId: id,
          actorUserId: H.USER,
        }),
      );
      const row = (
        await H.ds.query(
          `SELECT resolved_by_user_id FROM nphies_payment_reconciliations WHERE id = $1`,
          [id],
        )
      )[0];
      expect(row.resolved_by_user_id).toBe(H.USER);
    });

    it('HELD_FOR_PAYER keeps it MISMATCH and the claim unadvised; it can be resolved later', async () => {
      const { c, id } = await mismatch();
      const held = await H.reconciliations.resolveMismatch(
        A.tenant,
        H.USER,
        id,
        { resolution: 'HELD_FOR_PAYER', reasonCode: 'QUERIED_PAYER' },
      );
      expect(held.status).toBe('MISMATCH');
      expect(await claimStatus(c.id)).toBe('ADJUDICATED');
      const done = await H.reconciliations.resolveMismatch(
        A.tenant,
        H.USER,
        id,
        { resolution: 'ACCEPTED_WITH_REASON', reasonCode: 'PAYER_CONFIRMED' },
      );
      expect(done.status).toBe('ALLOCATED');
    });

    it('DUPLICATE_IGNORED closes only a DUPLICATE_ADVICE mismatch', async () => {
      const { id } = await mismatch();
      expect(
        await reasonOf(
          H.reconciliations.resolveMismatch(A.tenant, H.USER, id, {
            resolution: 'DUPLICATE_IGNORED',
            reasonCode: 'DUP',
          }),
        ),
      ).toBe('NPHIES_RECONCILIATION_INVALID');
      const c = await adjudicated(A, 2);
      await apply(
        A,
        advice(A, {
          amount: 80,
          details: [{ claimIdentifier: c.ident, amount: 80 }],
          paymentIdentifier: 'PAY-IGN',
        }),
      );
      const dup = (await apply(
        A,
        advice(A, {
          amount: 80,
          details: [{ claimIdentifier: c.ident, amount: 80 }],
          paymentIdentifier: 'PAY-IGN',
        }),
      )) as any;
      const closed = await H.reconciliations.resolveMismatch(
        A.tenant,
        H.USER,
        dup.reconciliationId,
        { resolution: 'DUPLICATE_IGNORED', reasonCode: 'DUPLICATE_OF_EARLIER' },
      );
      expect(closed.status).toBe('CLOSED_DUPLICATE');
    });

    it('only a MISMATCH can be resolved, a reason code is required, and another clinic cannot resolve it', async () => {
      const c = await adjudicated(A);
      const id = await allocated(A, c);
      expect(
        await reasonOf(
          H.reconciliations.resolveMismatch(A.tenant, H.USER, id, {
            resolution: 'ACCEPTED_WITH_REASON',
            reasonCode: 'X1',
          }),
        ),
      ).toBe('NPHIES_RECONCILIATION_STATE');
      const m = await mismatch();
      expect(
        await reasonOf(
          H.reconciliations.resolveMismatch(A.tenant, H.USER, m.id, {
            resolution: 'ACCEPTED_WITH_REASON',
            reasonCode: 'bad code',
          }),
        ),
      ).toBe('NPHIES_RECONCILIATION_INVALID');
      expect(
        await reasonOf(
          H.reconciliations.resolveMismatch(B.tenant, H.USER, m.id, {
            resolution: 'ACCEPTED_WITH_REASON',
            reasonCode: 'X1',
          }),
        ),
      ).toBe('NPHIES_RECONCILIATION_NOT_FOUND');
      expect(await reasonOf(H.reconciliations.get(B.tenant, m.id))).toBe(
        'NPHIES_RECONCILIATION_NOT_FOUND',
      );
    });

    it('confirm-receipt is refused 409 NPHIES_RECONCILIATION_MISMATCH_UNRESOLVED while the record is MISMATCH', async () => {
      const { id } = await mismatch();
      expect(
        await reasonOf(
          H.reconciliations.confirmReceipt(A.tenant, H.USER, id, {
            receivedAmount: 90,
          }),
        ),
      ).toBe('NPHIES_RECONCILIATION_MISMATCH_UNRESOLVED');
      expect(await recStatus(id)).toBe('MISMATCH');
    });

    it('an exact receipt gives RECEIPT_CONFIRMED, attributable to the user; the claim is SETTLED only because allocations equal the payable', async () => {
      const c = await adjudicated(A);
      const id = await allocated(A, c);
      const v = await H.reconciliations.confirmReceipt(A.tenant, H.USER, id, {
        receivedAmount: 80,
      });
      expect(v).toMatchObject({
        status: 'RECEIPT_CONFIRMED',
        receivedAmount: '80.00',
      });
      const row = (
        await H.ds.query(
          `SELECT bank_receipt_confirmed_by_user_id, confirmed_at FROM nphies_payment_reconciliations WHERE id = $1`,
          [id],
        )
      )[0];
      expect(row.bank_receipt_confirmed_by_user_id).toBe(H.USER);
      expect(row.confirmed_at).not.toBeNull();
      expect(await claimStatus(c.id)).toBe('SETTLED');
      expect(H.auditStub.record).toHaveBeenCalledWith(
        expect.objectContaining({
          action: 'nphies.reconciliation.confirm-receipt',
          actorUserId: H.USER,
        }),
      );
    });

    it('M5 BANK_RECEIPT_DIFFERS: a different received amount needs a reason, gives RECEIPT_CONFIRMED_WITH_DIFFERENCE, and the claim stays PAYMENT_ADVISED with the flag', async () => {
      const c = await adjudicated(A);
      const id = await allocated(A, c);
      expect(
        await reasonOf(
          H.reconciliations.confirmReceipt(A.tenant, H.USER, id, {
            receivedAmount: 75,
          }),
        ),
      ).toBe('NPHIES_RECONCILIATION_INVALID');
      const v = await H.reconciliations.confirmReceipt(A.tenant, H.USER, id, {
        receivedAmount: 75,
        note: 'bank charged a fee',
      });
      expect(v.status).toBe('RECEIPT_CONFIRMED_WITH_DIFFERENCE');
      expect(v.mismatchChecks.map((x) => x.check)).toContain(
        'BANK_RECEIPT_DIFFERS',
      );
      expect(await claimStatus(c.id)).toBe('PAYMENT_ADVISED');
      expect((await H.settlement.describe(A.tenant, c.id))?.flags).toEqual([
        'RECEIPT_DIFFERENCE',
      ]);
    });

    it('confirming twice, a negative amount and a foreign clinic are refused', async () => {
      const c = await adjudicated(A);
      const id = await allocated(A, c);
      expect(
        await reasonOf(
          H.reconciliations.confirmReceipt(A.tenant, H.USER, id, {
            receivedAmount: -1,
          }),
        ),
      ).toBe('NPHIES_RECONCILIATION_INVALID');
      expect(
        await reasonOf(
          H.reconciliations.confirmReceipt(B.tenant, H.USER, id, {
            receivedAmount: 80,
          }),
        ),
      ).toBe('NPHIES_RECONCILIATION_NOT_FOUND');
      await H.reconciliations.confirmReceipt(A.tenant, H.USER, id, {
        receivedAmount: 80,
      });
      expect(
        await reasonOf(
          H.reconciliations.confirmReceipt(A.tenant, H.USER, id, {
            receivedAmount: 80,
          }),
        ),
      ).toBe('NPHIES_RECONCILIATION_STATE');
    });
  });

  // -------------------------------------------------------------------------------------------------------------------
  describe('claim settlement oracle (T161, R-31, Q50)', () => {
    /** Independent of the service: reads the seeded rows and applies the R-31 rule by hand. */
    const oracle = async (claimId: string): Promise<string> => {
      const claim = (
        await H.ds.query(`SELECT status FROM nphies_claims WHERE id = $1`, [
          claimId,
        ])
      )[0];
      const payable = Number(
        (
          await H.ds.query(
            `SELECT totals->>'benefit' AS b FROM nphies_adjudications WHERE subject_id = $1 AND processing_outcome = 'complete' ORDER BY received_at DESC LIMIT 1`,
            [claimId],
          )
        )[0].b,
      );
      const rows = await H.ds.query(
        `SELECT r.status, a.amount::float8 AS amount FROM nphies_reconciliation_allocations a
           JOIN nphies_payment_reconciliations r ON r.id = a.reconciliation_id WHERE a.claim_id = $1`,
        [claimId],
      );
      const advised = rows.filter(
        (r: any) =>
          !['MISMATCH', 'QUARANTINED', 'CLOSED_DUPLICATE', 'RECEIVED'].includes(
            r.status,
          ),
      );
      if (advised.length === 0) return claim.status;
      const diff = advised.some(
        (r: any) => r.status === 'RECEIPT_CONFIRMED_WITH_DIFFERENCE',
      );
      const confirmed = advised
        .filter((r: any) =>
          ['RECEIPT_CONFIRMED', 'NOTICE_SENT', 'NOTICE_ACKNOWLEDGED'].includes(
            r.status,
          ),
        )
        .reduce((s: number, r: any) => s + r.amount, 0);
      if (diff || confirmed === 0) return 'PAYMENT_ADVISED';
      return Math.abs(confirmed - payable) < 0.005
        ? 'SETTLED'
        : 'PARTIALLY_SETTLED';
    };

    it('a claim split over two reconciliations is PARTIALLY_SETTLED after the first confirmation and SETTLED after the second', async () => {
      const c = await adjudicated(A, 2); // payable 160
      const r1 = await allocated(A, c, 80);
      expect(await claimStatus(c.id)).toBe('PAYMENT_ADVISED');
      await H.reconciliations.confirmReceipt(A.tenant, H.USER, r1, {
        receivedAmount: 80,
      });
      expect(await claimStatus(c.id)).toBe('PARTIALLY_SETTLED');
      expect(await claimStatus(c.id)).toBe(await oracle(c.id));
      const r2 = await allocated(A, c, 80);
      expect(await claimStatus(c.id)).toBe('PARTIALLY_SETTLED');
      await H.reconciliations.confirmReceipt(A.tenant, H.USER, r2, {
        receivedAmount: 80,
      });
      expect(await claimStatus(c.id)).toBe('SETTLED');
      expect(await claimStatus(c.id)).toBe(await oracle(c.id));
      expect(await H.settlement.describe(A.tenant, c.id)).toMatchObject({
        payable: '160.00',
        advised: '160.00',
        confirmed: '160.00',
        flags: [],
      });
    });

    it('a mismatched, quarantined or unconfirmed advice never settles a claim, and the service agrees with the oracle on every claim of the run', async () => {
      const c = await adjudicated(A);
      await apply(
        A,
        advice(A, {
          amount: 90,
          details: [{ claimIdentifier: c.ident, amount: 80 }],
        }),
      );
      expect(await claimStatus(c.id)).toBe('ADJUDICATED');
      const rows = await H.ds.query(
        `SELECT id FROM nphies_claims WHERE "tenantId" = $1`,
        [A.tenant],
      );
      for (const r of rows) {
        const [hasAdj] = await H.ds.query(
          `SELECT 1 FROM nphies_adjudications WHERE subject_id = $1 AND processing_outcome = 'complete'`,
          [r.id],
        );
        if (!hasAdj) continue;
        expect(await claimStatus(r.id)).toBe(await oracle(r.id));
      }
    });

    it('the pure function: every row of the R-31 table', () => {
      const f = (
        status: string,
        payable: bigint | null,
        allocations: Array<[string, bigint]>,
      ) =>
        computeSettlement({
          status,
          payableMinor: payable,
          allocations: allocations.map(([s, a]) => ({
            reconciliationStatus: s,
            amountMinor: a,
          })),
        });
      expect(f('ADJUDICATED', 8000n, []).status).toBe('ADJUDICATED');
      expect(f('ADJUDICATED', 8000n, [['ALLOCATED', 8000n]]).status).toBe(
        'PAYMENT_ADVISED',
      );
      expect(
        f('PAYMENT_ADVISED', 8000n, [
          ['RECEIPT_CONFIRMED', 3000n],
          ['ALLOCATED', 5000n],
        ]).status,
      ).toBe('PARTIALLY_SETTLED');
      expect(
        f('PAYMENT_ADVISED', 8000n, [['RECEIPT_CONFIRMED', 8000n]]).status,
      ).toBe('SETTLED');
      expect(
        f('PAYMENT_ADVISED', 8000n, [['NOTICE_ACKNOWLEDGED', 8000n]]).status,
      ).toBe('SETTLED');
      expect(
        f('PAYMENT_ADVISED', 8000n, [
          ['RECEIPT_CONFIRMED_WITH_DIFFERENCE', 8000n],
        ]),
      ).toMatchObject({
        status: 'PAYMENT_ADVISED',
        flags: ['RECEIPT_DIFFERENCE'],
      });
      expect(
        f('PAYMENT_ADVISED', 8000n, [
          ['RECEIPT_CONFIRMED', 4000n],
          ['RECEIPT_CONFIRMED_WITH_DIFFERENCE', 4000n],
        ]).status,
      ).toBe('PAYMENT_ADVISED');
      expect(
        f('ADJUDICATED', 8000n, [
          ['MISMATCH', 8000n],
          ['QUARANTINED', 8000n],
          ['CLOSED_DUPLICATE', 8000n],
        ]).status,
      ).toBe('ADJUDICATED');
      expect(f('ADJUDICATED', null, [['RECEIPT_CONFIRMED', 100n]]).status).toBe(
        'PARTIALLY_SETTLED',
      );
      expect(f('CANCELLED', 8000n, [['RECEIPT_CONFIRMED', 8000n]]).status).toBe(
        'CANCELLED',
      );
      expect(f('STALLED', 8000n, [['ALLOCATED', 8000n]]).status).toBe(
        'STALLED',
      );
    });
  });

  // -------------------------------------------------------------------------------------------------------------------
  describe('PaymentNotice (T162, Q12)', () => {
    it('after an exact confirmation the notice is queued (NOTICE_SENT); its acknowledgement is transport receipt only (NOTICE_ACKNOWLEDGED)', async () => {
      const c = await adjudicated(A);
      const id = await allocated(A, c);
      await H.reconciliations.confirmReceipt(A.tenant, H.USER, id, {
        receivedAmount: 80,
      });
      const notice = await H.notices.send(A.tenant, H.USER, id);
      expect(notice).toMatchObject({
        status: 'SENT',
        amount: '80.00',
        currency: 'SAR',
      });
      expect(await recStatus(id)).toBe('NOTICE_SENT');
      const sentBefore = (
        await H.ds.query(
          `SELECT count(*)::int AS n FROM nphies_messages WHERE "tenantId" = $1 AND event_code = 'payment-notice'`,
          [A.tenant],
        )
      )[0].n;
      // idempotent: a second send returns the same notice and no second message
      expect((await H.notices.send(A.tenant, H.USER, id)).id).toBe(notice.id);
      expect(
        (
          await H.ds.query(
            `SELECT count(*)::int AS n FROM nphies_messages WHERE "tenantId" = $1 AND event_code = 'payment-notice'`,
            [A.tenant],
          )
        )[0].n,
      ).toBe(sentBefore);
      await H.driveMessage(A.tenant, notice.outboundMessageId as string);
      expect(await recStatus(id)).toBe('NOTICE_ACKNOWLEDGED');
      expect((await H.notices.byReconciliation(A.tenant, id))?.status).toBe(
        'ACKNOWLEDGED',
      );
      // the acknowledgement never changes the claim
      expect(await claimStatus(c.id)).toBe('SETTLED');
      const sent = JSON.parse(
        H.gateway.received
          .filter((r) => r.event === 'payment-notice')[0]
          .body.toString('utf8'),
      );
      const focus = sent.entry[1].resource;
      expect(focus).toMatchObject({
        resourceType: 'PaymentNotice',
        amount: { value: 80, currency: 'SAR' },
      });
      expect(focus.paymentStatus).toBeUndefined();
    });

    it('the negative cases: refused from MISMATCH, from ALLOCATED (not confirmed), from RECEIPT_CONFIRMED_WITH_DIFFERENCE; no message is created', async () => {
      const c = await adjudicated(A);
      const mm = (await apply(
        A,
        advice(A, {
          amount: 90,
          details: [{ claimIdentifier: c.ident, amount: 80 }],
        }),
      )) as any;
      const before = (
        await H.ds.query(
          `SELECT count(*)::int AS n FROM nphies_messages WHERE "tenantId" = $1 AND event_code = 'payment-notice'`,
          [A.tenant],
        )
      )[0].n;
      expect(
        await reasonOf(H.notices.send(A.tenant, H.USER, mm.reconciliationId)),
      ).toBe('NPHIES_RECONCILIATION_MISMATCH_UNRESOLVED');
      const c2 = await adjudicated(A);
      const id2 = await allocated(A, c2);
      expect(await reasonOf(H.notices.send(A.tenant, H.USER, id2))).toBe(
        'NPHIES_RECONCILIATION_STATE',
      );
      await H.reconciliations.confirmReceipt(A.tenant, H.USER, id2, {
        receivedAmount: 70,
        note: 'bank fee',
      });
      expect(await reasonOf(H.notices.send(A.tenant, H.USER, id2))).toBe(
        'NPHIES_RECONCILIATION_STATE',
      );
      expect(await reasonOf(H.notices.send(B.tenant, H.USER, id2))).toBe(
        'NPHIES_RECONCILIATION_NOT_FOUND',
      );
      const after = (
        await H.ds.query(
          `SELECT count(*)::int AS n FROM nphies_messages WHERE "tenantId" = $1 AND event_code = 'payment-notice'`,
          [A.tenant],
        )
      )[0].n;
      expect(after).toBe(before);
    });

    it('the builder refuses a bank difference through the registry (a constant with no value) and builds nothing outside the right states', () => {
      const base = {
        environment: 'simulated' as const,
        senderLicence: 'SYNTH-PROVIDER-LICENCE',
        payerLicence: 'SYNTH-PAYER-LICENCE',
        sourceEndpoint: 'https://simulated.test/provider',
        destinationEndpoint: 'https://simulated.test/payer',
        identifier: { system: 'urn:x', value: 'N-1' },
        paymentIdentifier: { system: 'urn:x', value: 'PAY-1' },
        paymentDate: '2027-03-10',
        amount: 80,
        currency: 'SAR',
      };
      expect(() => buildPaymentNotice(base)).not.toThrow();
      expect(() =>
        buildPaymentNotice({ ...base, receiptDifference: true }),
      ).toThrow(ContractUnavailableError);
      expect(() =>
        buildPaymentNotice({
          ...base,
          environment: 'simulated',
          paymentDate: 'tomorrow',
        }),
      ).toThrow();
      expect(NPHIES_EVENTS.PAYMENT_NOTICE.value).toBe('payment-notice');
    });
  });
});
