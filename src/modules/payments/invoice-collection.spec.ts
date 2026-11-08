import {
  AppointmentPaymentStatus,
  InvoicePaymentStatus,
  InvoiceStatus,
} from '../../entities/enums';
import { ErrorCode } from '../../common/errors';
import {
  balanceDueCents,
  derivePaymentStatus,
  INVOICE_REFUSAL,
  recordCounterPayment,
  syncInvoiceBalance,
} from './invoice-collection';

/**
 * The collection rules, without a database: the pure state machine, and the
 * payment recorder against a small in-memory stand-in for the three tables it
 * touches. The row-lock / unique-index guarantees are exercised against real
 * PostgreSQL in `test/visit-checkout.e2e-spec.ts`.
 */

const TENANT = 't1';
const INVOICE = 'inv-1';
const APPT = 'a1';
const ACTOR = '11111111-1111-4111-8111-111111111111';

describe('derivePaymentStatus / balanceDueCents', () => {
  const s = (
    total: number,
    net: number,
    over: Partial<{ anyRefund: boolean; insured: boolean }> = {},
  ) =>
    derivePaymentStatus({
      totalCents: total,
      netCents: net,
      anyRefund: false,
      insured: false,
      ...over,
    });

  it.each([
    ['nothing paid', 100_000, 0, {}, InvoicePaymentStatus.UNPAID],
    ['part paid', 100_000, 50_000, {}, InvoicePaymentStatus.PARTIALLY_PAID],
    ['exactly paid', 100_000, 100_000, {}, InvoicePaymentStatus.PAID],
    ['a zero-fee visit', 0, 0, {}, InvoicePaymentStatus.PAID],
    [
      'insured, nothing collected',
      100_000,
      0,
      { insured: true },
      InvoicePaymentStatus.INSURANCE,
    ],
    [
      'part refunded',
      100_000,
      40_000,
      { anyRefund: true },
      InvoicePaymentStatus.PARTIALLY_REFUNDED,
    ],
    [
      'fully refunded',
      100_000,
      0,
      { anyRefund: true },
      InvoicePaymentStatus.REFUNDED,
    ],
  ])('%s → %s', (_n, total, net, over, expected) => {
    expect(s(total, net, over)).toBe(expected);
  });

  it('only an unpaid / part-paid invoice has an outstanding balance', () => {
    expect(balanceDueCents(InvoicePaymentStatus.UNPAID, 100_000, 0)).toBe(
      100_000,
    );
    expect(
      balanceDueCents(InvoicePaymentStatus.PARTIALLY_PAID, 100_000, 50_000),
    ).toBe(50_000);
    for (const st of [
      InvoicePaymentStatus.PAID,
      InvoicePaymentStatus.INSURANCE,
      InvoicePaymentStatus.REFUNDED,
      InvoicePaymentStatus.PARTIALLY_REFUNDED,
    ]) {
      expect(balanceDueCents(st, 100_000, 0)).toBe(0);
    }
  });

  it('never reports a negative balance', () => {
    expect(balanceDueCents(InvoicePaymentStatus.PARTIALLY_PAID, 100, 500)).toBe(
      0,
    );
  });
});

// ── A tiny in-memory database for the tables recordCounterPayment touches ──

interface FakePayment {
  id: string;
  invoiceId: string | null;
  amount: string;
  refunded_amount: string;
  status: string;
  payment_method: string | null;
  idempotency_key: string;
  paid_at: Date;
}

function fakeDb(
  opts: {
    total?: string;
    invoiceStatus?: InvoiceStatus;
    apptPaymentStatus?: AppointmentPaymentStatus;
    payments?: FakePayment[];
  } = {},
) {
  const state = {
    invoice: {
      id: INVOICE,
      total_amount: opts.total ?? '1000.00',
      status: opts.invoiceStatus ?? InvoiceStatus.OPEN,
      payment_status: InvoicePaymentStatus.UNPAID as InvoicePaymentStatus,
      paid_at: null as Date | null,
      paid_amount: '0.00',
      currency: 'SAR',
      appointmentId: APPT,
      branchId: 'b1',
      customerId: 'c1',
      appt_payment_status:
        opts.apptPaymentStatus ?? AppointmentPaymentStatus.UNPAID,
    },
    payments: opts.payments ?? ([] as FakePayment[]),
    apptPaymentStatus:
      opts.apptPaymentStatus ?? AppointmentPaymentStatus.UNPAID,
    transactions: 0,
    history: 0,
    nextId: 1,
  };
  const manager = {
    query: jest.fn(async (sql: string, params: unknown[] = []) => {
      if (sql.includes('FOR UPDATE OF i')) return [state.invoice];
      if (sql.includes('UPDATE "payments" SET "invoiceId"')) return [];
      if (sql.includes('COALESCE(SUM(CASE')) {
        const live = state.payments.filter((p) =>
          ['PAID', 'PARTIALLY_REFUNDED', 'REFUNDED'].includes(p.status),
        );
        const net = live
          .filter((p) => ['PAID', 'PARTIALLY_REFUNDED'].includes(p.status))
          .reduce(
            (n, p) => n + (Number(p.amount) - Number(p.refunded_amount)),
            0,
          );
        return [
          {
            net: net.toFixed(2),
            refunded: live.some((p) => Number(p.refunded_amount) > 0),
          },
        ];
      }
      if (sql.includes('UPDATE "invoices"') && sql.includes('"paid_amount"')) {
        state.invoice.paid_amount = String(params[2]);
        state.invoice.payment_status = params[3] as InvoicePaymentStatus;
        state.invoice.status = params[4] as InvoiceStatus;
        return [];
      }
      if (sql.includes('UPDATE "appointments"')) {
        if (state.apptPaymentStatus === AppointmentPaymentStatus.UNPAID) {
          state.apptPaymentStatus = AppointmentPaymentStatus.PAID;
        }
        return [];
      }
      if (sql.includes('"idempotency_key" = $1')) {
        return state.payments
          .filter((p) => p.idempotency_key === params[0])
          .slice(0, 1);
      }
      if (sql.includes("SET status = 'FAILED'")) return [];
      if (sql.includes('INSERT INTO "payments"')) {
        const key = params[8] as string;
        if (state.payments.some((p) => p.idempotency_key === key)) return [];
        const p: FakePayment = {
          id: `p${state.nextId++}`,
          invoiceId: params[4] as string,
          amount: String(params[5]),
          refunded_amount: '0.00',
          status: 'PAID',
          payment_method: params[9] as string,
          idempotency_key: key,
          paid_at: new Date(),
        };
        state.payments.push(p);
        return [{ id: p.id, paid_at: p.paid_at }];
      }
      if (sql.includes('INSERT INTO "transactions"')) {
        state.transactions++;
        return [];
      }
      throw new Error(`unexpected SQL: ${sql.slice(0, 80)}`);
    }),
    getRepository: jest.fn(() => ({
      create: (v: unknown) => v,
      save: jest.fn(async () => {
        state.history++;
      }),
    })),
  };
  return { state, manager: manager as never };
}

const pay = (
  manager: never,
  amount: number,
  key: string,
  method: 'cash' | 'card' = 'cash',
  assertAccess?: () => void,
) =>
  recordCounterPayment(manager, {
    tenantId: TENANT,
    invoiceId: INVOICE,
    method,
    amount,
    idempotencyKey: key,
    actorUserId: ACTOR,
    assertAccess,
  });

describe('recordCounterPayment — partial payments on ONE invoice', () => {
  it('500 then 500 on a 1000 invoice: UNPAID → PARTIALLY_PAID → PAID, two payments, one invoice', async () => {
    const { state, manager } = fakeDb();

    const first = await pay(manager, 500, 'k1', 'cash');
    expect(first.balance).toMatchObject({
      paymentStatus: InvoicePaymentStatus.PARTIALLY_PAID,
      paidAmount: 500,
      balanceDue: 500,
    });
    // A part-paid visit stays UNPAID on the booking's own axis.
    expect(state.apptPaymentStatus).toBe(AppointmentPaymentStatus.UNPAID);

    const second = await pay(manager, 500, 'k2', 'card');
    expect(second.balance).toMatchObject({
      paymentStatus: InvoicePaymentStatus.PAID,
      status: InvoiceStatus.PAID,
      paidAmount: 1000,
      balanceDue: 0,
    });
    expect(state.apptPaymentStatus).toBe(AppointmentPaymentStatus.PAID);
    expect(state.payments.map((p) => p.payment_method)).toEqual([
      'cash',
      'card',
    ]);
    expect(state.transactions).toBe(2);
  });

  it('refuses a payment above the outstanding balance (no overpayment) and writes nothing', async () => {
    const { state, manager } = fakeDb();
    await pay(manager, 700, 'k1');
    await expect(pay(manager, 400, 'k2')).rejects.toMatchObject({
      code: ErrorCode.UNPROCESSABLE_ENTITY,
      publicContext: {
        reason: INVOICE_REFUSAL.AMOUNT_EXCEEDS_BALANCE,
        balanceDue: 300,
      },
    });
    expect(state.payments).toHaveLength(1);
  });

  it.each([0, -5])('refuses an amount of %s', async (amount) => {
    const { state, manager } = fakeDb();
    await expect(pay(manager, amount, 'k1')).rejects.toMatchObject({
      publicContext: { reason: INVOICE_REFUSAL.INVALID_AMOUNT },
    });
    expect(state.payments).toHaveLength(0);
  });

  it('refuses a payment on a fully paid invoice', async () => {
    const { manager } = fakeDb();
    await pay(manager, 1000, 'k1');
    await expect(pay(manager, 1, 'k2')).rejects.toMatchObject({
      code: ErrorCode.CONFLICT,
      publicContext: { reason: INVOICE_REFUSAL.ALREADY_PAID },
    });
  });

  it('refuses an insured visit — no fee is collected', async () => {
    const { manager } = fakeDb({
      apptPaymentStatus: AppointmentPaymentStatus.INSURANCE,
    });
    await expect(pay(manager, 100, 'k1')).rejects.toMatchObject({
      publicContext: { reason: INVOICE_REFUSAL.INSURANCE },
    });
  });

  it('refuses a void invoice', async () => {
    const { manager } = fakeDb({ invoiceStatus: InvoiceStatus.VOID });
    await expect(pay(manager, 100, 'k1')).rejects.toMatchObject({
      publicContext: { reason: INVOICE_REFUSAL.VOID },
    });
  });

  it('the SAME Idempotency-Key replays the payment: no second row, no second ledger entry', async () => {
    const { state, manager } = fakeDb();
    const a = await pay(manager, 400, 'k1');
    const b = await pay(manager, 400, 'k1');
    expect(b.replay).toBe(true);
    expect(b.paymentId).toBe(a.paymentId);
    expect(state.payments).toHaveLength(1);
    expect(state.transactions).toBe(1);
    expect(b.balance.paidAmount).toBe(400);
  });

  it('a key reused for a DIFFERENT amount or method is a 409, never a silent second payment', async () => {
    const { state, manager } = fakeDb();
    await pay(manager, 400, 'k1', 'cash');
    await expect(pay(manager, 300, 'k1', 'cash')).rejects.toMatchObject({
      code: ErrorCode.CONFLICT,
      publicContext: { reason: INVOICE_REFUSAL.KEY_REUSED },
    });
    await expect(pay(manager, 400, 'k1', 'card')).rejects.toMatchObject({
      publicContext: { reason: INVOICE_REFUSAL.KEY_REUSED },
    });
    expect(state.payments).toHaveLength(1);
  });

  it('the caller’s access check runs on the locked invoice BEFORE anything is written', async () => {
    const { state, manager } = fakeDb();
    const deny = () => {
      throw Object.assign(new Error('not yours'), {
        code: ErrorCode.NOT_FOUND,
      });
    };
    await expect(pay(manager, 100, 'k1', 'cash', deny)).rejects.toThrow(
      'not yours',
    );
    expect(state.payments).toHaveLength(0);
  });

  it('amounts are summed in cents: 0.10 + 0.20 settles a 0.30 invoice exactly', async () => {
    const { manager } = fakeDb({ total: '0.30' });
    await pay(manager, 0.1, 'k1');
    const last = await pay(manager, 0.2, 'k2');
    expect(last.balance.paymentStatus).toBe(InvoicePaymentStatus.PAID);
    expect(last.balance.balanceDue).toBe(0);
  });
});

describe('syncInvoiceBalance — derived from the payments, never incremented', () => {
  it('a refund after payment drops the invoice to PARTIALLY_REFUNDED, then REFUNDED', async () => {
    const { state, manager } = fakeDb();
    await pay(manager, 1000, 'k1');
    state.payments[0].status = 'PARTIALLY_REFUNDED';
    state.payments[0].refunded_amount = '400.00';
    const partly = await syncInvoiceBalance(manager, TENANT, INVOICE);
    expect(partly).toMatchObject({
      paymentStatus: InvoicePaymentStatus.PARTIALLY_REFUNDED,
      paidAmount: 600,
      balanceDue: 0,
    });

    state.payments[0].status = 'REFUNDED';
    state.payments[0].refunded_amount = '1000.00';
    const fully = await syncInvoiceBalance(manager, TENANT, INVOICE);
    expect(fully).toMatchObject({
      paymentStatus: InvoicePaymentStatus.REFUNDED,
      status: InvoiceStatus.REFUNDED,
      paidAmount: 0,
    });
  });

  it('is idempotent: syncing twice changes nothing', async () => {
    const { manager } = fakeDb();
    await pay(manager, 250, 'k1');
    const a = await syncInvoiceBalance(manager, TENANT, INVOICE);
    const b = await syncInvoiceBalance(manager, TENANT, INVOICE);
    expect(b).toEqual(a);
  });

  it('a VOID invoice stays VOID however the payments change', async () => {
    const { manager } = fakeDb({ invoiceStatus: InvoiceStatus.VOID });
    const r = await syncInvoiceBalance(manager, TENANT, INVOICE);
    expect(r.status).toBe(InvoiceStatus.VOID);
  });
});
