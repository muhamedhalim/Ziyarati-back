import {
  AppointmentPaymentStatus,
  AppointmentStatus,
  InvoicePaymentStatus,
} from '../../entities/enums';
import { ErrorCode } from '../../common/errors';
import { PERMISSION } from '../../rbac/rbac.constants';
import * as collection from '../payments/invoice-collection';
import * as view from '../payments/invoice-view';
import { VisitCheckoutService } from './visit-checkout.service';

// The collection core has its own spec (and a real-PostgreSQL e2e): here only
// the ORCHESTRATION matters — what runs, in which order, inside which
// transaction, and what is deliberately NOT done.
jest.mock('../payments/invoice-collection', () => ({
  ...jest.requireActual('../payments/invoice-collection'),
  issueInvoiceForAppointment: jest.fn(),
  syncInvoiceBalance: jest.fn(),
  recordCounterPayment: jest.fn(),
  bumpInvoiceDocumentVersion: jest.fn(),
  buildVisitInvoiceDraft: jest.fn(),
}));
jest.mock('../payments/invoice-view', () => ({
  loadInvoiceView: jest.fn(),
  draftInvoiceView: jest.fn(),
}));

const c = collection as jest.Mocked<typeof collection>;
const v = view as jest.Mocked<typeof view>;

const TENANT = 't1';
const APPT = 'a1';
const RECEPTION = {
  id: 'u1',
  permissions: [
    PERMISSION.APPOINTMENTS_PAYMENT_COLLECT,
    PERMISSION.APPOINTMENTS_UPDATE,
  ],
};
const COLLECT_ONLY = {
  id: 'u2',
  permissions: [PERMISSION.APPOINTMENTS_PAYMENT_COLLECT],
};

const balance = (over: Partial<collection.InvoiceBalance> = {}) =>
  ({
    invoiceId: 'inv-1',
    totalAmount: 1000,
    paidAmount: 0,
    balanceDue: 1000,
    paymentStatus: InvoicePaymentStatus.UNPAID,
    status: 'OPEN',
    currency: 'SAR',
    ...over,
  }) as collection.InvoiceBalance;

const counterResult = (over: Partial<collection.CounterPaymentResult> = {}) =>
  ({
    paymentId: 'p1',
    amount: 500,
    method: 'cash',
    paidAt: new Date('2026-11-08T10:00:00Z'),
    replay: false,
    balance: balance({
      paidAmount: 500,
      balanceDue: 500,
      paymentStatus: InvoicePaymentStatus.PARTIALLY_PAID,
    }),
    ...over,
  }) as collection.CounterPaymentResult;

describe('VisitCheckoutService', () => {
  let service: VisitCheckoutService;
  let order: string[];
  let visitRow: Record<string, unknown>;
  let allowBranch: boolean;
  let audit: { record: jest.Mock };
  let emitter: { emit: jest.Mock };
  let queue: { enqueueAnalyticsInvoiceDocument: jest.Mock };
  let usage: { incrementIfWithinLimit: jest.Mock; increment: jest.Mock };
  let inTx: boolean;

  beforeEach(() => {
    order = [];
    inTx = false;
    allowBranch = true;
    visitRow = {
      id: APPT,
      status: AppointmentStatus.COMPLETED,
      payment_status: AppointmentPaymentStatus.UNPAID,
      total_amount: '1000.00',
      currency: 'SAR',
      branchId: 'b1',
    };
    const manager = {
      query: jest.fn(async (sql: string) => {
        if (sql.includes('FROM "appointments"')) return [visitRow];
        if (sql.includes('FROM "invoices"')) return [];
        return [];
      }),
    };
    const dataSource = {
      manager,
      query: manager.query,
      transaction: jest.fn(async (cb: (m: unknown) => unknown) => {
        inTx = true;
        try {
          return await cb(manager);
        } finally {
          inTx = false;
        }
      }),
    };
    audit = { record: jest.fn().mockResolvedValue(undefined) };
    emitter = { emit: jest.fn() };
    queue = {
      enqueueAnalyticsInvoiceDocument: jest.fn().mockResolvedValue(undefined),
    };

    usage = {
      incrementIfWithinLimit: jest.fn(async () => {
        order.push(`meter${inTx ? '@tx' : ''}`);
        return { applied: true, used: 0, limit: null, fundedBy: 'plan' };
      }),
      increment: jest.fn(async () => {
        order.push(`count${inTx ? '@tx' : ''}`);
      }),
    };

    c.issueInvoiceForAppointment.mockReset().mockImplementation(async () => {
      order.push(`issue${inTx ? '@tx' : ''}`);
      return { invoiceId: 'inv-1', created: true };
    });
    c.syncInvoiceBalance.mockReset().mockResolvedValue(balance());
    c.recordCounterPayment.mockReset().mockImplementation(async () => {
      order.push(`pay${inTx ? '@tx' : ''}`);
      return counterResult();
    });
    c.bumpInvoiceDocumentVersion.mockReset().mockResolvedValue(3);
    v.loadInvoiceView.mockReset().mockResolvedValue({ id: 'inv-1' } as never);

    service = new VisitCheckoutService(
      dataSource as never,
      {
        resolveCurrent: jest.fn().mockResolvedValue({ branchIds: null }),
        isAllowed: jest.fn(() => allowBranch),
      } as never,
      audit as never,
      emitter as never,
      queue as never,
      usage as never,
    );
  });

  const payment = { method: 'cash' as const, amount: 500 };

  describe('checkout', () => {
    it('issues the invoice and takes the payment IN ONE TRANSACTION, then does the side effects after the commit', async () => {
      const res = await service.checkout(TENANT, RECEPTION, APPT, {
        payment,
        idempotencyKey: 'k1',
      });

      expect(order).toEqual(['issue@tx', 'pay@tx', 'meter@tx']);
      expect(c.recordCounterPayment).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          tenantId: TENANT,
          invoiceId: 'inv-1',
          method: 'cash',
          amount: 500,
          idempotencyKey: 'k1',
          actorUserId: 'u1',
        }),
      );
      expect(res).toMatchObject({
        appointmentId: APPT,
        invoiceCreated: true,
        payment: { id: 'p1', amount: 500, method: 'cash', replay: false },
        invoice: { id: 'inv-1' },
      });
      expect(audit.record).toHaveBeenCalledTimes(1);
      expect(emitter.emit).toHaveBeenCalledTimes(1);
      expect(queue.enqueueAnalyticsInvoiceDocument).toHaveBeenCalledWith({
        tenantId: TENANT,
        invoiceId: 'inv-1',
        documentVersion: 3,
      });
    });

    it.each([
      AppointmentStatus.CONFIRMED,
      AppointmentStatus.IN_PROGRESS,
      AppointmentStatus.COMPLETED,
    ])(
      'a %s visit CAN be invoiced and paid, and the appointment row is never written (status / started_at / completed_at / queue untouched)',
      async (status) => {
        visitRow.status = status;
        const manager = (
          service as never as { dataSource: { manager: { query: jest.Mock } } }
        ).dataSource.manager;
        await expect(
          service.checkout(TENANT, RECEPTION, APPT, {
            payment,
            idempotencyKey: 'k1',
          }),
        ).resolves.toMatchObject({ invoiceCreated: true });
        expect(c.issueInvoiceForAppointment).toHaveBeenCalledTimes(1);
        const writes = manager.query.mock.calls
          .map((c0: unknown[]) => String(c0[0]))
          .filter((q: string) =>
            /(UPDATE|INSERT\s+INTO)\s+"?(appointments|patient_queue|queue)/i.test(
              q,
            ),
          );
        expect(writes).toEqual([]);
      },
    );

    it('an OPEN consultation can be invoiced WITHOUT a payment (issue only)', async () => {
      visitRow.status = AppointmentStatus.IN_PROGRESS;
      const res = await service.checkout(TENANT, RECEPTION, APPT, {
        idempotencyKey: 'k1',
      });
      expect(res).toMatchObject({ invoiceCreated: true, payment: null });
      expect(c.recordCounterPayment).not.toHaveBeenCalled();
      expect(c.bumpInvoiceDocumentVersion).toHaveBeenCalledTimes(1);
    });

    it('checkout on a completed visit never touches the appointment row (no status / started_at / completed_at write)', async () => {
      const manager = (service as never as { dataSource: { manager: { query: jest.Mock } } }).dataSource.manager;
      await service.checkout(TENANT, RECEPTION, APPT, {
        payment,
        idempotencyKey: 'k1',
      });
      const writes = manager.query.mock.calls
        .map((c0: unknown[]) => String(c0[0]))
        .filter((q: string) => /UPDATE\s+"?appointments/i.test(q));
      expect(writes).toEqual([]);
    });

    it('…but a collect-only user CAN collect on a visit the doctor already completed', async () => {
      await expect(
        service.checkout(TENANT, COLLECT_ONLY, APPT, {
          payment,
          idempotencyKey: 'k1',
        }),
      ).resolves.toMatchObject({ invoiceCreated: true });
    });

    it('a repeated click (same Idempotency-Key) neither duplicates the invoice nor the payment', async () => {
      c.issueInvoiceForAppointment.mockResolvedValue({
        invoiceId: 'inv-1',
        created: false,
      });
      c.recordCounterPayment.mockResolvedValue(counterResult({ replay: true }));
      const res = await service.checkout(TENANT, RECEPTION, APPT, {
        payment,
        idempotencyKey: 'k1',
      });
      expect(res).toMatchObject({ invoiceCreated: false });
      expect(res.payment?.replay).toBe(true);
      expect(c.bumpInvoiceDocumentVersion).not.toHaveBeenCalled();
    });

    it('collecting the remaining balance after a partial payment reuses the SAME invoice (no new invoice)', async () => {
      c.issueInvoiceForAppointment.mockResolvedValue({
        invoiceId: 'inv-1',
        created: false,
      });
      const res = await service.checkout(TENANT, RECEPTION, APPT, {
        payment: { method: 'cash', amount: 500 },
        idempotencyKey: 'k2',
      });
      expect(res.invoiceCreated).toBe(false);
      expect(c.recordCounterPayment).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ invoiceId: 'inv-1', amount: 500 }),
      );
    });

    it.each([
      [AppointmentStatus.PENDING_PAYMENT, 'AWAITING_CONFIRMATION'],
      [AppointmentStatus.CANCELLED, 'VISIT_NOT_ENDABLE'],
      [AppointmentStatus.NO_SHOW, 'VISIT_NOT_ENDABLE'],
      [AppointmentStatus.RESCHEDULED, 'VISIT_NOT_ENDABLE'],
    ])('a %s visit has no session to end (409 %s)', async (status, reason) => {
      visitRow.status = status;
      await expect(
        service.checkout(TENANT, RECEPTION, APPT, {
          payment,
          idempotencyKey: 'k1',
        }),
      ).rejects.toMatchObject({
        code: ErrorCode.CONFLICT,
        publicContext: { reason },
      });
      expect(c.issueInvoiceForAppointment).not.toHaveBeenCalled();
    });

    it('a balance is due and no payment was sent → the invoice is issued UNPAID (collected later), no payment audit/event', async () => {
      const res = await service.checkout(TENANT, RECEPTION, APPT, {
        idempotencyKey: 'k1',
      });
      expect(res).toMatchObject({ invoiceCreated: true, payment: null });
      expect(c.recordCounterPayment).not.toHaveBeenCalled();
      expect(audit.record).not.toHaveBeenCalled();
      expect(emitter.emit).not.toHaveBeenCalled();
    });

    it('nothing to collect (insured / already paid / zero fee) → invoice with no payment', async () => {
      c.syncInvoiceBalance.mockResolvedValue(
        balance({
          balanceDue: 0,
          paymentStatus: InvoicePaymentStatus.INSURANCE,
        }),
      );
      const res = await service.checkout(TENANT, RECEPTION, APPT, {
        idempotencyKey: 'k1',
      });
      expect(c.recordCounterPayment).not.toHaveBeenCalled();
      expect(res).toMatchObject({ payment: null });
    });

    it('a failing payment leaves no events, audit rows or renders behind', async () => {
      c.recordCounterPayment.mockRejectedValue(
        Object.assign(new Error('over balance'), {
          code: ErrorCode.UNPROCESSABLE_ENTITY,
        }),
      );
      await expect(
        service.checkout(TENANT, RECEPTION, APPT, {
          payment,
          idempotencyKey: 'k1',
        }),
      ).rejects.toThrow('over balance');
      expect(audit.record).not.toHaveBeenCalled();
      expect(emitter.emit).not.toHaveBeenCalled();
      expect(queue.enqueueAnalyticsInvoiceDocument).not.toHaveBeenCalled();
    });

    it('a replayed request (same Idempotency-Key) emits NO second audit row / event / render', async () => {
      c.issueInvoiceForAppointment.mockResolvedValue({
        invoiceId: 'inv-1',
        created: false,
      });
      c.recordCounterPayment.mockResolvedValue(counterResult({ replay: true }));
      const res = await service.checkout(TENANT, RECEPTION, APPT, {
        payment,
        idempotencyKey: 'k1',
      });
      expect(res.payment?.replay).toBe(true);
      expect(audit.record).not.toHaveBeenCalled();
      expect(emitter.emit).not.toHaveBeenCalled();
      expect(c.bumpInvoiceDocumentVersion).not.toHaveBeenCalled();
      expect(queue.enqueueAnalyticsInvoiceDocument).not.toHaveBeenCalled();
    });

    it('an out-of-branch (or foreign) appointment is a 404 before anything else happens', async () => {
      allowBranch = false;
      await expect(
        service.checkout(TENANT, RECEPTION, APPT, {
          payment,
          idempotencyKey: 'k1',
        }),
      ).rejects.toMatchObject({ code: ErrorCode.NOT_FOUND });
    });

    it('a render that cannot be queued never fails a committed payment', async () => {
      queue.enqueueAnalyticsInvoiceDocument.mockRejectedValue(
        new Error('redis down'),
      );
      await expect(
        service.checkout(TENANT, RECEPTION, APPT, {
          payment,
          idempotencyKey: 'k1',
        }),
      ).resolves.toMatchObject({ payment: { id: 'p1' } });
    });
  });

  describe('recordInvoicePayment (a further instalment on the SAME invoice)', () => {
    it('records the payment under the branch check and returns the updated invoice', async () => {
      c.recordCounterPayment.mockImplementation(async (_m, args) => {
        await args.assertAccess?.({ branchId: 'b1' });
        return counterResult();
      });
      const res = await service.recordInvoicePayment(
        TENANT,
        RECEPTION,
        'inv-1',
        {
          payment,
          idempotencyKey: 'k9',
        },
      );
      expect(res.payment).toMatchObject({ id: 'p1', replay: false });
      expect(c.issueInvoiceForAppointment).not.toHaveBeenCalled();
    });

    it("another branch's invoice is a 404 and nothing is recorded", async () => {
      allowBranch = false;
      c.recordCounterPayment.mockImplementation(async (_m, args) => {
        await args.assertAccess?.({ branchId: 'b2' });
        return counterResult();
      });
      await expect(
        service.recordInvoicePayment(TENANT, RECEPTION, 'inv-1', {
          payment,
          idempotencyKey: 'k9',
        }),
      ).rejects.toMatchObject({ code: ErrorCode.NOT_FOUND });
      expect(audit.record).not.toHaveBeenCalled();
    });
  });

  describe('markPaid (the legacy shortcut over the same core)', () => {
    it('pays the WHOLE outstanding balance in one payment, keyed by the balance so a retry replays', async () => {
      c.syncInvoiceBalance.mockResolvedValue(balance({ balanceDue: 400 }));
      await service.markPaid(TENANT, APPT, 'u1', { method: 'card' });
      expect(c.recordCounterPayment).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          amount: 400,
          method: 'card',
          idempotencyKey: `markpaid:${APPT}:40000`,
        }),
      );
    });

    it('refuses a visit that is not completed', async () => {
      visitRow.status = AppointmentStatus.IN_PROGRESS;
      await expect(service.markPaid(TENANT, APPT, 'u1')).rejects.toMatchObject({
        code: ErrorCode.CONFLICT,
        publicContext: { reason: 'VISIT_NOT_COMPLETED' },
      });
    });

    // T023 characterization (NPHIES spec 020): pins today's insured-visit refusal. WP-F (T138) changes it deliberately.
    it('T023: an insured visit is refused before any payment is attempted', async () => {
      visitRow.payment_status = AppointmentPaymentStatus.INSURANCE;
      await expect(service.markPaid(TENANT, APPT, 'u1')).rejects.toMatchObject({
        publicContext: { reason: 'VISIT_COVERED_BY_INSURANCE' },
      });
      expect(c.recordCounterPayment).not.toHaveBeenCalled();
    });

    it('refuses an insured visit and a visit with no fee', async () => {
      visitRow.payment_status = AppointmentPaymentStatus.INSURANCE;
      await expect(service.markPaid(TENANT, APPT, 'u1')).rejects.toMatchObject({
        publicContext: { reason: 'VISIT_COVERED_BY_INSURANCE' },
      });
      visitRow.payment_status = AppointmentPaymentStatus.UNPAID;
      visitRow.total_amount = '0.00';
      await expect(service.markPaid(TENANT, APPT, 'u1')).rejects.toMatchObject({
        code: ErrorCode.UNPROCESSABLE_ENTITY,
        publicContext: { reason: 'VISIT_HAS_NO_FEE' },
      });
    });

    it('a visit that is already paid answers alreadyPaid and writes nothing', async () => {
      c.syncInvoiceBalance.mockResolvedValue(
        balance({
          paymentStatus: InvoicePaymentStatus.PAID,
          balanceDue: 0,
          paidAmount: 1000,
        }),
      );
      // an existing live invoice is found by the lookup
      (service as unknown as { findLiveInvoiceId: unknown }).findLiveInvoiceId =
        jest.fn().mockResolvedValue('inv-1');
      const res = await service.markPaid(TENANT, APPT, 'u1');
      expect(res.alreadyPaid).toBe(true);
      expect(c.recordCounterPayment).not.toHaveBeenCalled();
      expect(audit.record).not.toHaveBeenCalled();
    });
  });

  describe('monthly invoice meter', () => {
    const OVER = { applied: false, used: 5, limit: 5, fundedBy: 'none' };
    const checkout = () =>
      service.checkout(TENANT, RECEPTION, APPT, {
        payment,
        idempotencyKey: 'k1',
      });

    it('a new invoice takes one unit, asked under the route’s own capability', async () => {
      await checkout();
      expect(usage.incrementIfWithinLimit).toHaveBeenCalledWith(
        TENANT,
        'INVOICES',
        1,
        expect.anything(),
        ['appointments'],
      );
      expect(usage.increment).not.toHaveBeenCalled();
    });

    it('at the limit, checkout is refused inside the transaction and nothing follows it', async () => {
      usage.incrementIfWithinLimit.mockResolvedValueOnce(OVER);
      await expect(checkout()).rejects.toMatchObject({
        code: ErrorCode.USAGE_LIMIT_EXCEEDED,
        publicContext: { metric: 'INVOICES', used: 5, limit: 5 },
      });
      expect(audit.record).not.toHaveBeenCalled();
      expect(emitter.emit).not.toHaveBeenCalled();
      expect(queue.enqueueAnalyticsInvoiceDocument).not.toHaveBeenCalled();
    });

    it('mark-paid is refused at the limit too', async () => {
      usage.incrementIfWithinLimit.mockResolvedValueOnce(OVER);
      await expect(service.markPaid(TENANT, APPT, 'u1')).rejects.toMatchObject({
        code: ErrorCode.USAGE_LIMIT_EXCEEDED,
      });
    });

    it('an existing invoice takes no unit', async () => {
      c.issueInvoiceForAppointment.mockResolvedValue({
        invoiceId: 'inv-1',
        created: false,
      });
      await checkout();
      await service.markPaid(TENANT, APPT, 'u1');
      expect(usage.incrementIfWithinLimit).not.toHaveBeenCalled();
      expect(usage.increment).not.toHaveBeenCalled();
    });

    it('money already taken before the invoice was issued is counted, never refused', async () => {
      c.syncInvoiceBalance.mockResolvedValue(
        balance({
          paymentStatus: InvoicePaymentStatus.PAID,
          balanceDue: 0,
          paidAmount: 1000,
        }),
      );
      await service.checkout(TENANT, RECEPTION, APPT, { idempotencyKey: 'k1' });
      await service.markPaid(TENANT, APPT, 'u1');
      expect(usage.increment).toHaveBeenCalledTimes(2);
      expect(usage.incrementIfWithinLimit).not.toHaveBeenCalled();
    });
  });

  describe('preview', () => {
    it('shows a draft built from backend data when nothing is issued yet — and writes nothing', async () => {
      c.buildVisitInvoiceDraft.mockResolvedValue({} as never);
      v.draftInvoiceView.mockReturnValue({
        id: null,
        paymentStatus: InvoicePaymentStatus.UNPAID,
        insured: false,
        balanceDue: 1000,
      } as never);
      const res = await service.preview(TENANT, RECEPTION, APPT);
      expect(res).toMatchObject({
        appointmentStatus: AppointmentStatus.COMPLETED,
        issuable: true,
        collectable: true,
        reason: null,
      });
      expect(c.issueInvoiceForAppointment).not.toHaveBeenCalled();
    });

    it.each([AppointmentStatus.CONFIRMED, AppointmentStatus.IN_PROGRESS])(
      'a %s visit is previewed as issuable (no consultation gate), nothing written',
      async (status) => {
        visitRow.status = status;
        c.buildVisitInvoiceDraft.mockResolvedValue({} as never);
        v.draftInvoiceView.mockReturnValue({
          id: null,
          paymentStatus: InvoicePaymentStatus.UNPAID,
          insured: false,
          balanceDue: 1000,
        } as never);
        const res = await service.preview(TENANT, RECEPTION, APPT);
        expect(res).toMatchObject({
          appointmentStatus: status,
          issuable: true,
          collectable: true,
          reason: null,
        });
        expect(c.issueInvoiceForAppointment).not.toHaveBeenCalled();
      },
    );

    it('a cancelled visit cannot be previewed for invoicing (409)', async () => {
      visitRow.status = AppointmentStatus.CANCELLED;
      await expect(service.preview(TENANT, RECEPTION, APPT)).rejects.toMatchObject({
        code: ErrorCode.CONFLICT,
        publicContext: { reason: 'VISIT_NOT_ENDABLE' },
      });
    });

    // T023 characterization (NPHIES spec 020): pins today's zero patient balance for an insured visit.
    it('T023: an insured visit previews a zero balance and is not collectable', async () => {
      c.buildVisitInvoiceDraft.mockResolvedValue({} as never);
      v.draftInvoiceView.mockReturnValue({
        id: null,
        paymentStatus: InvoicePaymentStatus.INSURANCE,
        insured: true,
        balanceDue: 0,
      } as never);
      const res = await service.preview(TENANT, RECEPTION, APPT);
      expect(res.collectable).toBe(false);
      expect(res.invoice).toMatchObject({
        paymentStatus: InvoicePaymentStatus.INSURANCE,
        balanceDue: 0,
      });
    });

    it('an insured visit is never collectable', async () => {
      c.buildVisitInvoiceDraft.mockResolvedValue({} as never);
      v.draftInvoiceView.mockReturnValue({
        id: null,
        paymentStatus: InvoicePaymentStatus.INSURANCE,
        insured: true,
        balanceDue: 0,
      } as never);
      const res = await service.preview(TENANT, RECEPTION, APPT);
      expect(res.collectable).toBe(false);
    });
  });
});
