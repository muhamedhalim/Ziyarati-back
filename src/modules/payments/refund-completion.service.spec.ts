// Spec 018: the treasury mirror of a money event has its own tests (finance-treasury e2e); here it is a no-op.
jest.mock('../treasury/treasury-hooks', () => ({
  recordCounterPaymentMovement: jest.fn(async () => null),
  recordRefundMovement: jest.fn(async () => null),
  recordOnlineCaptureMovement: jest.fn(async () => null),
  recordPayoutMovements: jest.fn(async () => []),
  resolveChosenAccount: jest.fn(),
}));

// Spec 018 (T096): the compensation deduction has its own specs (compensation.real-data); here it is a no-op.
jest.mock('../staff/compensation/compensation-earning', () => ({
  recordCompensationRefundDeduction: jest.fn(async () => ({ written: 0 })),
  recordCompensationForCompletedVisit: jest.fn(async () => ({ written: 0 })),
}));

import { RefundCompletionService } from './refund-completion.service';
import { PaymentStatus, SettlementStatus } from '../../entities/enums';
import {
  createMockEntityManager,
  createMockQueryBuilder,
  createMockRepository,
  MockEntityManager,
  MockQueryBuilder,
  MockRepository,
} from '../../../test/utils/mock-factories';
import { Refund } from '../../entities/Payments/Refund';
import { Payment } from '../../entities/Payments/Payment';

// The invoice re-derivation has its own specs; here only the stamps are under test.
jest.mock('./invoice-collection', () => ({
  ...jest.requireActual('./invoice-collection'),
  syncInvoiceBalance: jest.fn().mockResolvedValue(undefined),
}));

const TENANT = 't1';

describe('RefundCompletionService.complete', () => {
  let service: RefundCompletionService;
  let m: MockEntityManager;
  let refundRepo: MockRepository;
  let paymentRepo: MockRepository;
  let transactions: { record: jest.Mock };
  let adjustments: { recordClawbackIfSettled: jest.Mock };
  let emitter: { emit: jest.Mock };
  let builders: MockQueryBuilder[];
  /** `{sum}` rows getRawOne() answers, one per query builder, last value sticks. */
  let sums: string[];

  const payment = (over: Record<string, unknown> = {}): any => ({
    id: 'pay-1',
    amount: 100,
    currency: 'SAR',
    status: PaymentStatus.PAID,
    settlement_mode: 'INTERNAL',
    settlement_status: SettlementStatus.UNSETTLED,
    ...over,
  });
  const refund = (over: Record<string, unknown> = {}): any => ({
    id: 'rf-1',
    amount: 60,
    status: 'PENDING',
    ...over,
  });
  const outbox = () =>
    builders
      .flatMap((qb) => qb.values.mock.calls.map(([row]) => row))
      .filter((row) => row?.job_name === 'payments.outcome');

  beforeEach(() => {
    refundRepo = createMockRepository();
    paymentRepo = createMockRepository();
    refundRepo.save.mockImplementation(async (r: any) => r);
    paymentRepo.save.mockImplementation(async (p: any) => p);
    m = createMockEntityManager(
      new Map<unknown, MockRepository>([
        [Refund, refundRepo],
        [Payment, paymentRepo],
      ]),
    );
    builders = [];
    sums = ['0.00'];
    m.createQueryBuilder = jest.fn(() => {
      const qb = createMockQueryBuilder();
      const next = sums.length > 1 ? sums.shift()! : sums[0];
      qb.getRawOne = jest.fn().mockResolvedValue({ sum: next });
      builders.push(qb);
      return qb;
    });
    transactions = { record: jest.fn().mockResolvedValue(undefined) };
    adjustments = {
      recordClawbackIfSettled: jest.fn().mockResolvedValue(undefined),
    };
    emitter = { emit: jest.fn() };
    service = new RefundCompletionService(
      transactions as any,
      adjustments as any,
      emitter as any,
    );
  });

  describe('succeeded', () => {
    it('books the refund, stamps the gateway id, writes the ledger row and advances the payment (partial)', async () => {
      // re-clamp read = 0 succeeded so far, cumulative read after = 60
      sums = ['0.00', '60.00'];
      const p = payment();
      const r = refund();

      const out = await service.complete(m as any, {
        tenantId: TENANT,
        payment: p,
        refund: r,
        outcome: 'succeeded',
        gatewayRefundId: 're_1',
        gatewayTransactionId: 'chg_1',
        raw: { id: 're_1' },
      });

      expect(out.status).toBe('SUCCEEDED');
      expect(r).toMatchObject({
        status: 'SUCCEEDED',
        gateway_refund_id: 're_1',
      });
      expect(transactions.record).toHaveBeenCalledWith(
        TENANT,
        'pay-1',
        expect.objectContaining({
          type: 'refund',
          amount: 60,
          status: 'succeeded',
          gatewayTransactionId: 'chg_1',
          raw: { id: 're_1' },
        }),
        m,
      );
      expect(p).toMatchObject({
        status: PaymentStatus.PARTIALLY_REFUNDED,
        refunded_amount: 60,
        refund_status: 'PARTIAL',
      });
      expect(p.refunded_at).toBeInstanceOf(Date);
      expect(out.paymentStatus).toBe(PaymentStatus.PARTIALLY_REFUNDED);
      expect(out.recordedEvent).toMatchObject({
        refundId: 'rf-1',
        refundedCumulativeMinor: 6000,
        paymentTotalMinor: 10000,
      });
    });

    it('a refund that completes the payment makes it REFUNDED / FULL', async () => {
      sums = ['0.00', '100.00'];
      const p = payment();
      await service.complete(m as any, {
        tenantId: TENANT,
        payment: p,
        refund: refund({ amount: 100 }),
        outcome: 'succeeded',
      });
      expect(p).toMatchObject({
        status: PaymentStatus.REFUNDED,
        refund_status: 'FULL',
        refunded_amount: 100,
      });
    });

    it('queues BOTH durable consequences in the same transaction: entitlement reversal AND the booking payment-status', async () => {
      sums = ['0.00', '60.00'];
      await service.complete(m as any, {
        tenantId: TENANT,
        payment: payment(),
        refund: refund(),
        outcome: 'succeeded',
      });
      expect(outbox()).toEqual([
        expect.objectContaining({
          dedupe_key: 'payment-outcome-refund-rf-1',
          payload: {
            tenantId: TENANT,
            paymentId: 'pay-1',
            outcome: 'refund_recorded',
            refundId: 'rf-1',
          },
        }),
        expect.objectContaining({
          dedupe_key: 'payment-outcome-refunded-pay-1-6000',
          payload: {
            tenantId: TENANT,
            paymentId: 'pay-1',
            outcome: 'refunded',
          },
        }),
      ]);
    });

    it('re-clamps: a gateway success is refused (FAILED) when the true total would pass the payment amount', async () => {
      sums = ['60.00']; // 60 already succeeded; this 60 would make 120 > 100
      const p = payment();
      const r = refund();

      const out = await service.complete(m as any, {
        tenantId: TENANT,
        payment: p,
        refund: r,
        outcome: 'succeeded',
      });

      expect(out.status).toBe('FAILED');
      expect(out.failureReason).toMatch(
        /exceed the remaining refundable balance/,
      );
      expect(r.status).toBe('FAILED');
      expect(p.status).toBe(PaymentStatus.PAID);
      expect(outbox()).toEqual([]);
      expect(out.recordedEvent).toBeUndefined();
    });

    it('does not re-clamp away a refund that exactly fills the payment', async () => {
      sums = ['40.00', '100.00'];
      const out = await service.complete(m as any, {
        tenantId: TENANT,
        payment: payment(),
        refund: refund({ amount: 60 }),
        outcome: 'succeeded',
      });
      expect(out.status).toBe('SUCCEEDED');
    });
  });

  describe('failed', () => {
    it('marks the refund FAILED, records the ledger row, and leaves the payment and the outbox alone', async () => {
      const p = payment();
      const r = refund();

      const out = await service.complete(m as any, {
        tenantId: TENANT,
        payment: p,
        refund: r,
        outcome: 'failed',
        failureReason: 'Refund was rejected by the payment gateway',
        gatewayTransactionId: 'chg_1',
      });

      expect(out).toMatchObject({
        status: 'FAILED',
        paymentStatus: PaymentStatus.PAID,
        failureReason: 'Refund was rejected by the payment gateway',
      });
      expect(r.status).toBe('FAILED');
      expect(transactions.record).toHaveBeenCalledWith(
        TENANT,
        'pay-1',
        expect.objectContaining({ type: 'refund', status: 'failed' }),
        m,
      );
      expect(paymentRepo.save).not.toHaveBeenCalled();
      expect(outbox()).toEqual([]);
      expect(adjustments.recordClawbackIfSettled).not.toHaveBeenCalled();
    });

    it('keeps an already-known gateway id and does not overwrite it', async () => {
      const r = refund({ gateway_refund_id: 're_keep' });
      await service.complete(m as any, {
        tenantId: TENANT,
        payment: payment(),
        refund: r,
        outcome: 'failed',
        gatewayRefundId: 're_other',
      });
      expect(r.gateway_refund_id).toBe('re_keep');
    });
  });

  describe('the internal clawback is only for money ZiyaraTech itself holds', () => {
    it.each([
      ['INTERNAL', true],
      ['PROVIDER', false], // Tap debits the clinic wallet directly
      ['NONE', false],
    ])('settlement_mode %s → clawback called: %s', async (mode, called) => {
      sums = ['0.00', '60.00'];
      await service.complete(m as any, {
        tenantId: TENANT,
        payment: payment({
          settlement_mode: mode,
          settlement_status: SettlementStatus.SETTLED,
        }),
        refund: refund(),
        outcome: 'succeeded',
      });
      expect(adjustments.recordClawbackIfSettled.mock.calls.length).toBe(
        called ? 1 : 0,
      );
    });
  });

  describe('announce (the webhook path only)', () => {
    it('builds payment.refunded with isPartial for a partial refund', async () => {
      sums = ['0.00', '60.00'];
      const out = await service.complete(m as any, {
        tenantId: TENANT,
        payment: payment(),
        refund: refund(),
        outcome: 'succeeded',
        announce: { customerId: 'c1', appointmentId: 'a1' },
      });
      expect(out.refundedEvent).toMatchObject({
        paymentId: 'pay-1',
        customerId: 'c1',
        appointmentId: 'a1',
        isPartial: true,
        amount: 100,
        currency: 'SAR',
      });
    });

    it('is not built without the flag, nor for a failed refund', async () => {
      sums = ['0.00', '60.00'];
      const a = await service.complete(m as any, {
        tenantId: TENANT,
        payment: payment(),
        refund: refund(),
        outcome: 'succeeded',
      });
      expect(a.refundedEvent).toBeUndefined();

      const b = await service.complete(m as any, {
        tenantId: TENANT,
        payment: payment(),
        refund: refund({ id: 'rf-2' }),
        outcome: 'failed',
        announce: { customerId: 'c1' },
      });
      expect(b.refundedEvent).toBeUndefined();
    });
  });

  describe('emitAfterCommit', () => {
    it('emits the in-process events of a committed completion', async () => {
      sums = ['0.00', '100.00'];
      const out = await service.complete(m as any, {
        tenantId: TENANT,
        payment: payment(),
        refund: refund({ amount: 100 }),
        outcome: 'succeeded',
        announce: { customerId: 'c1' },
      });
      service.emitAfterCommit(out);
      expect(emitter.emit).toHaveBeenCalledWith(
        'refund.recorded',
        expect.objectContaining({ refundId: 'rf-1' }),
      );
      expect(emitter.emit).toHaveBeenCalledWith(
        'payment.refunded',
        expect.objectContaining({ paymentId: 'pay-1', isPartial: false }),
      );
    });

    it('emits nothing for no completion or a failed one', async () => {
      service.emitAfterCommit(undefined);
      const out = await service.complete(m as any, {
        tenantId: TENANT,
        payment: payment(),
        refund: refund(),
        outcome: 'failed',
      });
      service.emitAfterCommit(out);
      expect(emitter.emit).not.toHaveBeenCalled();
    });
  });

  /**
   * Spec 018 (T022, Q1, OD-2/OD-12): the ONE completion point stamps WHEN the
   * refund completed and what it did to its invoice — exactly once.
   */
  describe('completion stamps (completed_at, invoice_effect)', () => {
    /** Scripts `m.query`: the payment's invoice id, then the invoice facts. */
    const invoiceFacts = (facts: {
      total: string;
      paid: string;
      credited?: string;
      returned?: string;
    } | null) => {
      (m as any).query.mockImplementation(async (sql: string) => {
        if (/SELECT "invoiceId"(, "appointmentId")? FROM "payments"/.test(sql)) {
          return facts
            ? [{ invoiceId: 'inv-1', appointmentId: null }]
            : [{ invoiceId: null, appointmentId: null }];
        }
        if (/FROM "invoices" i/.test(sql)) {
          return facts
            ? [
                {
                  total: facts.total,
                  paid: facts.paid,
                  credited: facts.credited ?? '0',
                  returned: facts.returned ?? '0',
                },
              ]
            : [];
        }
        return [];
      });
    };

    it('stamps completed_at for a success AND for a failure', async () => {
      sums = ['0.00', '60.00'];
      invoiceFacts(null);
      const ok = refund();
      await service.complete(m as any, {
        tenantId: TENANT,
        payment: payment(),
        refund: ok,
        outcome: 'succeeded',
      });
      expect(ok.completed_at).toBeInstanceOf(Date);

      const bad = refund({ id: 'rf-2' });
      await service.complete(m as any, {
        tenantId: TENANT,
        payment: payment(),
        refund: bad,
        outcome: 'failed',
      });
      expect(bad.completed_at).toBeInstanceOf(Date);
      // A failed refund never classifies an invoice effect.
      expect(bad.invoice_effect).toBeUndefined();
    });

    it('CREDIT when the invoice was fully paid immediately before the refund', async () => {
      sums = ['0.00', '60.00'];
      invoiceFacts({ total: '100.00', paid: '100.00' });
      const r = refund();
      await service.complete(m as any, {
        tenantId: TENANT,
        payment: payment(),
        refund: r,
        outcome: 'succeeded',
      });
      expect(r.invoice_effect).toBe('CREDIT');
    });

    it('RETURN when the invoice was only partly paid (the remainder stays owed)', async () => {
      sums = ['0.00', '60.00'];
      invoiceFacts({ total: '100.00', paid: '60.00' });
      const r = refund();
      await service.complete(m as any, {
        tenantId: TENANT,
        payment: payment({ amount: 60 }),
        refund: r,
        outcome: 'succeeded',
      });
      expect(r.invoice_effect).toBe('RETURN');
    });

    it('a second refund after a CREDIT is still a CREDIT: the credit already cleared what was owed', async () => {
      sums = ['30.00', '60.00'];
      // total 100, paid 100, an earlier 30 credit → nothing owed before this one.
      invoiceFacts({ total: '100.00', paid: '100.00', credited: '30.00' });
      const r = refund({ amount: 30 });
      await service.complete(m as any, {
        tenantId: TENANT,
        payment: payment(),
        refund: r,
        outcome: 'succeeded',
      });
      expect(r.invoice_effect).toBe('CREDIT');
    });

    it('a refund after a RETURN stays a RETURN: money was handed back and is owed again', async () => {
      sums = ['30.00', '60.00'];
      // total 100, paid 100, an earlier 30 RETURN → 30 is owed again.
      invoiceFacts({ total: '100.00', paid: '100.00', returned: '30.00' });
      const r = refund({ amount: 30 });
      await service.complete(m as any, {
        tenantId: TENANT,
        payment: payment(),
        refund: r,
        outcome: 'succeeded',
      });
      expect(r.invoice_effect).toBe('RETURN');
    });

    it('no invoice → invoice_effect stays unset (NULL), completed_at still stamped', async () => {
      sums = ['0.00', '60.00'];
      invoiceFacts(null);
      const r = refund();
      await service.complete(m as any, {
        tenantId: TENANT,
        payment: payment(),
        refund: r,
        outcome: 'succeeded',
      });
      expect(r.invoice_effect).toBeUndefined();
      expect(r.completed_at).toBeInstanceOf(Date);
    });

    it('a replayed completion changes neither stamp (x3)', async () => {
      sums = ['0.00', '60.00'];
      invoiceFacts({ total: '100.00', paid: '100.00' });
      const first = new Date('2026-01-05T10:00:00Z');
      const r = refund({ completed_at: first, invoice_effect: 'RETURN' });
      for (let i = 0; i < 3; i++) {
        sums = ['0.00', '60.00'];
        await service.complete(m as any, {
          tenantId: TENANT,
          payment: payment(),
          refund: r,
          outcome: 'succeeded',
        });
      }
      expect(r.completed_at).toBe(first);
      expect(r.invoice_effect).toBe('RETURN');
    });
  });
});
