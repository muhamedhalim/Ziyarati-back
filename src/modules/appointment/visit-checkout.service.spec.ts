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
  let appointments: {
    applyStatusChangeInTx: jest.Mock;
    afterStatusChange: jest.Mock;
  };
  let audit: { record: jest.Mock };
  let emitter: { emit: jest.Mock };
  let queue: { enqueueAnalyticsInvoiceDocument: jest.Mock };
  let inTx: boolean;

  beforeEach(() => {
    order = [];
    inTx = false;
    allowBranch = true;
    visitRow = {
      id: APPT,
      status: AppointmentStatus.IN_PROGRESS,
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
    appointments = {
      applyStatusChangeInTx: jest.fn(async () => {
        order.push(`status${inTx ? '@tx' : ''}`);
        return AppointmentStatus.IN_PROGRESS;
      }),
      afterStatusChange: jest.fn(async () => {
        order.push(`afterStatus${inTx ? '@tx' : ''}`);
      }),
    };
    audit = { record: jest.fn().mockResolvedValue(undefined) };
    emitter = { emit: jest.fn() };
    queue = {
      enqueueAnalyticsInvoiceDocument: jest.fn().mockResolvedValue(undefined),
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
      appointments as never,
      audit as never,
      emitter as never,
      queue as never,
    );
  });

  const payment = { method: 'cash' as const, amount: 500 };

  describe('checkout', () => {
    it('ends the session, issues the invoice and takes the payment IN ONE TRANSACTION, then does the side effects after the commit', async () => {
      const res = await service.checkout(TENANT, RECEPTION, APPT, {
        payment,
        idempotencyKey: 'k1',
      });

      expect(order).toEqual(['status@tx', 'issue@tx', 'pay@tx', 'afterStatus']);
      expect(appointments.applyStatusChangeInTx).toHaveBeenCalledWith(
        expect.anything(),
        TENANT,
        'u1',
        APPT,
        expect.objectContaining({ status: AppointmentStatus.COMPLETED }),
      );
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
        completed: true,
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

    it('a visit that is already COMPLETED is not completed again (no second status log / event)', async () => {
      visitRow.status = AppointmentStatus.COMPLETED;
      const res = await service.checkout(TENANT, RECEPTION, APPT, {
        payment,
        idempotencyKey: 'k1',
      });
      expect(appointments.applyStatusChangeInTx).not.toHaveBeenCalled();
      expect(appointments.afterStatusChange).not.toHaveBeenCalled();
      expect(res.completed).toBe(false);
    });

    it('without update / status.update permission an open session cannot be ended (403) and nothing is written', async () => {
      await expect(
        service.checkout(TENANT, COLLECT_ONLY, APPT, {
          payment,
          idempotencyKey: 'k1',
        }),
      ).rejects.toMatchObject({
        code: ErrorCode.FORBIDDEN,
        publicContext: { reason: 'NOT_PERMITTED_TO_COMPLETE' },
      });
      expect(appointments.applyStatusChangeInTx).not.toHaveBeenCalled();
      expect(c.issueInvoiceForAppointment).not.toHaveBeenCalled();
    });

    it('…but a collect-only user CAN collect on a visit the doctor already completed', async () => {
      visitRow.status = AppointmentStatus.COMPLETED;
      await expect(
        service.checkout(TENANT, COLLECT_ONLY, APPT, {
          payment,
          idempotencyKey: 'k1',
        }),
      ).resolves.toMatchObject({ completed: false });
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

    it('a balance is due and no payment was sent → 422 PAYMENT_REQUIRED (the transaction rolls the completion back)', async () => {
      await expect(
        service.checkout(TENANT, RECEPTION, APPT, { idempotencyKey: 'k1' }),
      ).rejects.toMatchObject({
        code: ErrorCode.UNPROCESSABLE_ENTITY,
        publicContext: { reason: 'PAYMENT_REQUIRED', balanceDue: 1000 },
      });
      expect(c.recordCounterPayment).not.toHaveBeenCalled();
      // Nothing after the commit ran: the throw left the transaction.
      expect(appointments.afterStatusChange).not.toHaveBeenCalled();
      expect(audit.record).not.toHaveBeenCalled();
      expect(emitter.emit).not.toHaveBeenCalled();
    });

    it('nothing to collect (insured / already paid / zero fee) → ends the session with no payment', async () => {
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
      expect(res).toMatchObject({ completed: true, payment: null });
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
      expect(appointments.afterStatusChange).not.toHaveBeenCalled();
      expect(audit.record).not.toHaveBeenCalled();
      expect(emitter.emit).not.toHaveBeenCalled();
      expect(queue.enqueueAnalyticsInvoiceDocument).not.toHaveBeenCalled();
    });

    it('a replayed request (same Idempotency-Key) emits NO second audit row / event / render', async () => {
      visitRow.status = AppointmentStatus.COMPLETED;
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
      expect(appointments.applyStatusChangeInTx).not.toHaveBeenCalled();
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
      visitRow.status = AppointmentStatus.COMPLETED;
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
      await expect(service.markPaid(TENANT, APPT, 'u1')).rejects.toMatchObject({
        code: ErrorCode.CONFLICT,
        publicContext: { reason: 'VISIT_NOT_COMPLETED' },
      });
    });

    it('refuses an insured visit and a visit with no fee', async () => {
      visitRow.status = AppointmentStatus.COMPLETED;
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
      visitRow.status = AppointmentStatus.COMPLETED;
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
        appointmentStatus: AppointmentStatus.IN_PROGRESS,
        completable: true,
        collectable: true,
        reason: null,
      });
      expect(c.issueInvoiceForAppointment).not.toHaveBeenCalled();
    });

    it('a collect-only caller sees an open session as not completable', async () => {
      c.buildVisitInvoiceDraft.mockResolvedValue({} as never);
      v.draftInvoiceView.mockReturnValue({
        id: null,
        paymentStatus: InvoicePaymentStatus.UNPAID,
        insured: false,
        balanceDue: 1000,
      } as never);
      const res = await service.preview(TENANT, COLLECT_ONLY, APPT);
      expect(res).toMatchObject({
        completable: false,
        collectable: false,
        reason: 'NOT_PERMITTED_TO_COMPLETE',
      });
    });

    it('an insured visit is never collectable', async () => {
      visitRow.status = AppointmentStatus.COMPLETED;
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
