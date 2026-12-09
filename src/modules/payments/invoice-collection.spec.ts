// Spec 018: the treasury mirror of a money event has its own tests (finance-treasury e2e); here it is a no-op.
jest.mock('../treasury/treasury-hooks', () => ({
  recordCounterPaymentMovement: jest.fn(async () => null),
  recordRefundMovement: jest.fn(async () => null),
  recordOnlineCaptureMovement: jest.fn(async () => null),
  recordPayoutMovements: jest.fn(async () => []),
  resolveChosenAccount: jest.fn(),
}));

import {
  AppointmentPaymentStatus,
  InvoicePaymentStatus,
  InvoiceStatus,
} from '../../entities/enums';
import { ErrorCode } from '../../common/errors';
import {
  deriveInvoiceCollection,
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

describe('deriveInvoiceCollection — the Q2 / OD-2 rule (spec 018, R4)', () => {
  const c = (
    total: number,
    paid: number,
    over: Partial<{
      refunded: number;
      returned: number;
      insured: boolean;
      excluded: boolean;
    }> = {},
  ) =>
    deriveInvoiceCollection({
      totalCents: total,
      paidCents: paid,
      refundedCents: over.refunded ?? 0,
      returnedCents: over.returned ?? 0,
      insured: over.insured ?? false,
      excludedFromReceivables: over.excluded,
    });

  it.each([
    ['nothing paid', 100_000, 0, {}, InvoicePaymentStatus.UNPAID, 100_000],
    ['part paid', 100_000, 50_000, {}, InvoicePaymentStatus.PARTIALLY_PAID, 50_000],
    ['exactly paid', 100_000, 100_000, {}, InvoicePaymentStatus.PAID, 0],
    ['a zero-fee visit', 0, 0, {}, InvoicePaymentStatus.PAID, 0],
    [
      'insured, nothing collected',
      100_000,
      0,
      { insured: true },
      InvoicePaymentStatus.INSURANCE,
      0,
    ],
  ])('%s → %s (due %d)', (_n, total, paid, over, status, due) => {
    expect(c(total, paid, over)).toMatchObject({
      paymentStatus: status,
      balanceDueCents: due,
    });
  });

  it('S2.1 — 300, paid 200, refund 50 (a RETURN): 150 still owed, the invoice stays collectable', () => {
    expect(c(30_000, 20_000, { refunded: 5_000, returned: 5_000 })).toEqual({
      paymentStatus: InvoicePaymentStatus.PARTIALLY_PAID,
      heldCents: 15_000,
      balanceDueCents: 15_000,
    });
  });

  it('S2.2 / OD-2 — fully paid 300, refund 50 (a CREDIT): nothing is reopened', () => {
    expect(c(30_000, 30_000, { refunded: 5_000 })).toEqual({
      paymentStatus: InvoicePaymentStatus.PARTIALLY_REFUNDED,
      heldCents: 25_000,
      balanceDueCents: 0,
    });
  });

  it('a credit that refunds everything is REFUNDED and owes nothing', () => {
    expect(c(30_000, 30_000, { refunded: 30_000 })).toMatchObject({
      paymentStatus: InvoicePaymentStatus.REFUNDED,
      heldCents: 0,
      balanceDueCents: 0,
    });
  });

  it('US3 AC9 — 400 invoice, 200 paid, 100 returned: 300 owed', () => {
    expect(c(40_000, 20_000, { refunded: 10_000, returned: 10_000 })).toMatchObject({
      paymentStatus: InvoicePaymentStatus.PARTIALLY_PAID,
      balanceDueCents: 30_000,
    });
  });

  it('everything collected went back as a RETURN: UNPAID again, the whole total is owed', () => {
    expect(c(30_000, 20_000, { refunded: 20_000, returned: 20_000 })).toMatchObject({
      paymentStatus: InvoicePaymentStatus.UNPAID,
      balanceDueCents: 30_000,
    });
  });

  it('re-collecting after a RETURN settles the invoice: PAID, not "refunded"', () => {
    // 200 + 150 paid, 50 returned → 300 held = the total.
    expect(c(30_000, 35_000, { refunded: 5_000, returned: 5_000 })).toMatchObject({
      paymentStatus: InvoicePaymentStatus.PAID,
      balanceDueCents: 0,
    });
  });

  it('legacy refunds (no class) count as credits: the old "refund settles it" history is kept', () => {
    // total 300, paid 300, 300 refunded with no recorded class.
    expect(c(30_000, 30_000, { refunded: 30_000, returned: 0 })).toMatchObject({
      paymentStatus: InvoicePaymentStatus.REFUNDED,
      balanceDueCents: 0,
    });
  });

  it('a VOID / DRAFT invoice and an insured one are never receivables', () => {
    expect(c(30_000, 0, { excluded: true }).balanceDueCents).toBe(0);
    expect(c(30_000, 0, { insured: true }).balanceDueCents).toBe(0);
  });

  it('never reports a negative balance, and clamps nonsense inputs', () => {
    expect(c(100, 500).balanceDueCents).toBe(0);
    expect(c(100, 50, { refunded: 900, returned: 900 })).toMatchObject({
      heldCents: 0,
      balanceDueCents: 100,
    });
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
  /** Owning clinic; seeded rows without one belong to TENANT. */
  tenantId?: string;
  paid_at: Date;
  card_type?: string | null;
  amount_received?: string | null;
  change_due?: string | null;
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
      balance_due: '0.00',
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
    returnedCents: 0,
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
        const sum = (pick: (p: FakePayment) => number) =>
          live.reduce((n, p) => n + pick(p), 0).toFixed(2);
        return [
          {
            net: net.toFixed(2),
            paid: sum((p) => Number(p.amount)),
            refunded: sum((p) => Number(p.refunded_amount)),
            returned: (state.returnedCents / 100).toFixed(2),
          },
        ];
      }
      if (sql.includes('UPDATE "invoices"') && sql.includes('"paid_amount"')) {
        state.invoice.paid_amount = String(params[2]);
        state.invoice.payment_status = params[3] as InvoicePaymentStatus;
        state.invoice.status = params[4] as InvoiceStatus;
        state.invoice.balance_due = String(params[5]);
        return [];
      }
      if (sql.includes('UPDATE "appointments"')) {
        if (state.apptPaymentStatus === AppointmentPaymentStatus.UNPAID) {
          state.apptPaymentStatus = AppointmentPaymentStatus.PAID;
        }
        return [];
      }
      // Mirrors UQ_payments_tenant_idempotency_key: keys are unique PER TENANT.
      if (sql.includes('"tenantId" = $1 AND "idempotency_key" = $2')) {
        return state.payments
          .filter(
            (p) => (p.tenantId ?? TENANT) === params[0] && p.idempotency_key === params[1],
          )
          .slice(0, 1);
      }
      if (sql.includes("SET status = 'FAILED'")) return [];
      if (sql.includes('INSERT INTO "payments"')) {
        const key = params[8] as string;
        const tenant = params[0] as string;
        if (
          state.payments.some(
            (p) => (p.tenantId ?? TENANT) === tenant && p.idempotency_key === key,
          )
        ) {
          return [];
        }
        const p: FakePayment = {
          id: `p${state.nextId++}`,
          invoiceId: params[4] as string,
          amount: String(params[5]),
          refunded_amount: '0.00',
          status: 'PAID',
          payment_method: params[9] as string,
          idempotency_key: key,
          tenantId: tenant,
          paid_at: new Date(),
          card_type: params[14] as string | null,
          amount_received:
            params[15] === null ? null : Number(params[15]).toFixed(2),
          change_due:
            params[16] === null ? null : Number(params[16]).toFixed(2),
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

  it('T-07: the replay lookup is tenant-scoped — another clinic\'s payment under the same key string is never returned', async () => {
    const { state, manager } = fakeDb();
    // Another clinic holds a payment whose key spells exactly this clinic's
    // derived counter key (legal now that keys are unique per tenant).
    state.payments.push({
      id: 'foreign',
      invoiceId: 'other-invoice',
      amount: '400.00',
      refunded_amount: '0.00',
      status: 'PAID',
      payment_method: 'cash',
      idempotency_key: `counter:${TENANT}:k1`,
      tenantId: 'another-clinic',
      paid_at: new Date(),
    });
    const a = await pay(manager, 400, 'k1');
    expect(a.replay).toBeFalsy();
    expect(a.paymentId).not.toBe('foreign');
    expect(state.payments.filter((p) => (p.tenantId ?? TENANT) === TENANT)).toHaveLength(1);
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

describe('recordCounterPayment — cash tender and card type', () => {
  const tender = (
    manager: never,
    over: {
      method?: 'cash' | 'card';
      amount?: number;
      amountReceived?: number;
      cardType?: 'mada' | 'gcc' | 'visa' | 'mastercard';
      key?: string;
    } = {},
  ) =>
    recordCounterPayment(manager, {
      tenantId: TENANT,
      invoiceId: INVOICE,
      method: over.method ?? 'cash',
      amount: over.amount ?? 1000,
      amountReceived: over.amountReceived,
      cardType: over.cardType,
      idempotencyKey: over.key ?? 'k1',
      actorUserId: ACTOR,
    });

  it('cash BELOW the balance is refused with the remaining amount; nothing is written', async () => {
    const { state, manager } = fakeDb();
    await expect(
      tender(manager, { amountReceived: 999.99 }),
    ).rejects.toMatchObject({
      code: ErrorCode.UNPROCESSABLE_ENTITY,
      publicContext: {
        reason: INVOICE_REFUSAL.CASH_BELOW_BALANCE,
        balanceDue: 1000,
        remaining: 0.01,
      },
    });
    expect(state.payments).toHaveLength(0);
    expect(state.transactions).toBe(0);
  });

  it('cash EQUAL to the balance settles it with no change', async () => {
    const { state, manager } = fakeDb();
    const r = await tender(manager, { amountReceived: 1000 });
    expect(r).toMatchObject({ amountReceived: 1000, changeDue: 0 });
    expect(r.balance.paymentStatus).toBe(InvoicePaymentStatus.PAID);
    expect(state.payments[0]).toMatchObject({
      amount: '1000',
      amount_received: '1000.00',
      change_due: '0.00',
    });
  });

  it('cash ABOVE the balance records the change; only the balance counts as money', async () => {
    const { state, manager } = fakeDb({ total: '0.30' });
    const r = await tender(manager, { amount: 0.3, amountReceived: 1 });
    // 1.00 - 0.30 in cents: exactly 0.70, never 0.7000000000000001.
    expect(r).toMatchObject({ amount: 0.3, amountReceived: 1, changeDue: 0.7 });
    expect(r.balance.paidAmount).toBe(0.3);
    expect(state.payments[0]).toMatchObject({
      amount: '0.3',
      change_due: '0.70',
    });
  });

  it('the threshold is the OUTSTANDING balance once something has been paid', async () => {
    const { manager } = fakeDb();
    await pay(manager, 700, 'k0', 'card');
    const r = await tender(manager, { amount: 300, amountReceived: 500 });
    expect(r.changeDue).toBe(200);
  });

  it('with cash tendered, the payment must settle the whole balance (stale or manipulated amount → 409)', async () => {
    const { state, manager } = fakeDb();
    await expect(
      tender(manager, { amount: 1, amountReceived: 1000 }),
    ).rejects.toMatchObject({
      code: ErrorCode.CONFLICT,
      publicContext: {
        reason: INVOICE_REFUSAL.BALANCE_CHANGED,
        balanceDue: 1000,
      },
    });
    expect(state.payments).toHaveLength(0);
  });

  it.each(['mada', 'gcc', 'visa', 'mastercard'] as const)(
    'a %s card payment stores the card type',
    async (cardType) => {
      const { state, manager } = fakeDb();
      const r = await tender(manager, { method: 'card', cardType });
      expect(r.cardType).toBe(cardType);
      expect(state.payments[0]).toMatchObject({
        card_type: cardType,
        amount_received: null,
        change_due: null,
      });
    },
  );

  it('a card type on cash, or cash tender on a card, is refused', async () => {
    const { state, manager } = fakeDb();
    await expect(
      tender(manager, { cardType: 'visa', amountReceived: 1000 }),
    ).rejects.toMatchObject({
      publicContext: { reason: INVOICE_REFUSAL.INVALID_TENDER },
    });
    await expect(
      tender(manager, {
        method: 'card',
        cardType: 'visa',
        amountReceived: 1000,
      }),
    ).rejects.toMatchObject({
      publicContext: { reason: INVOICE_REFUSAL.INVALID_TENDER },
    });
    expect(state.payments).toHaveLength(0);
  });

  it('a replay must repeat the same cash received and card type', async () => {
    const { state, manager } = fakeDb();
    await tender(manager, { amountReceived: 1200 });
    await expect(
      tender(manager, { amountReceived: 1200 }),
    ).resolves.toMatchObject({ replay: true, changeDue: 200 });
    await expect(
      tender(manager, { amountReceived: 1500 }),
    ).rejects.toMatchObject({
      publicContext: { reason: INVOICE_REFUSAL.KEY_REUSED },
    });

    const other = fakeDb();
    await tender(other.manager, { method: 'card', cardType: 'mada' });
    await expect(
      tender(other.manager, { method: 'card', cardType: 'visa' }),
    ).rejects.toMatchObject({
      publicContext: { reason: INVOICE_REFUSAL.KEY_REUSED },
    });
    expect(state.payments).toHaveLength(1);
    expect(other.state.payments).toHaveLength(1);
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

  it('S2.1 — 300, 200 paid, 50 returned: balance 150 is STORED, 150 is accepted, 151 is refused', async () => {
    const { state, manager } = fakeDb({ total: '300.00' });
    await pay(manager, 200, 'k1');
    state.payments[0].status = 'PARTIALLY_REFUNDED';
    state.payments[0].refunded_amount = '50.00';
    state.returnedCents = 5_000;

    const synced = await syncInvoiceBalance(manager, TENANT, INVOICE);
    expect(synced).toMatchObject({
      paymentStatus: InvoicePaymentStatus.PARTIALLY_PAID,
      paidAmount: 150,
      balanceDue: 150,
    });
    expect(state.invoice.balance_due).toBe('150');

    await expect(pay(manager, 151, 'k2')).rejects.toMatchObject({
      publicContext: {
        reason: INVOICE_REFUSAL.AMOUNT_EXCEEDS_BALANCE,
        balanceDue: 150,
      },
    });
    const settled = await pay(manager, 150, 'k3');
    expect(settled.balance).toMatchObject({
      paymentStatus: InvoicePaymentStatus.PAID,
      balanceDue: 0,
    });
    expect(state.invoice.balance_due).toBe('0');
  });

  it('S2.2 — fully paid 300 then a 50 credit: no balance reopens and no payment is accepted', async () => {
    const { state, manager } = fakeDb({ total: '300.00' });
    await pay(manager, 300, 'k1');
    state.payments[0].status = 'PARTIALLY_REFUNDED';
    state.payments[0].refunded_amount = '50.00';
    const synced = await syncInvoiceBalance(manager, TENANT, INVOICE);
    expect(synced).toMatchObject({
      paymentStatus: InvoicePaymentStatus.PARTIALLY_REFUNDED,
      balanceDue: 0,
    });
    await expect(pay(manager, 10, 'k2')).rejects.toMatchObject({
      publicContext: { reason: INVOICE_REFUSAL.REFUNDED },
    });
  });

  it('a VOID invoice owes nothing', async () => {
    const { state, manager } = fakeDb({ invoiceStatus: InvoiceStatus.VOID });
    await syncInvoiceBalance(manager, TENANT, INVOICE);
    expect(state.invoice.balance_due).toBe('0');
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

/**
 * NPHIES spec 020, task T023 (characterization). These pin TODAY's behaviour of an insured visit
 * before any NPHIES change: the invoice reads INSURANCE, nothing is owed, and a counter payment is
 * refused. They are not a statement of the target behaviour. Work package WP-F (task T138, gated by
 * G-LXXXI) changes insured-visit patient-share handling and must update these tests deliberately.
 */
describe('T023 characterization — insured visit today (NC-2)', () => {
  it.each([
    ['a priced visit', 100_000],
    ['a large visit', 5_000_000],
  ])(
    'insured, %s: INSURANCE status and a zero balance, never a receivable',
    (_n, total) => {
      const r = deriveInvoiceCollection({
        totalCents: total,
        paidCents: 0,
        refundedCents: 0,
        returnedCents: 0,
        insured: true,
      });
      expect(r.paymentStatus).toBe(InvoicePaymentStatus.INSURANCE);
      expect(r.balanceDueCents).toBe(0);
    },
  );

  it('syncInvoiceBalance on an insured visit stores INSURANCE and balance_due 0 with no payment row', async () => {
    const { state, manager } = fakeDb({
      apptPaymentStatus: AppointmentPaymentStatus.INSURANCE,
    });
    const synced = await syncInvoiceBalance(manager, TENANT, INVOICE);
    expect(synced.paymentStatus).toBe(InvoicePaymentStatus.INSURANCE);
    expect(synced.balanceDue).toBe(0);
    expect(state.invoice.payment_status).toBe(InvoicePaymentStatus.INSURANCE);
    expect(Number(state.invoice.balance_due)).toBe(0);
    expect(state.payments).toHaveLength(0);
  });

  it('a refused counter payment on an insured visit writes no payment row and no ledger entry', async () => {
    const { state, manager } = fakeDb({
      apptPaymentStatus: AppointmentPaymentStatus.INSURANCE,
    });
    await expect(pay(manager, 100, 'k-ins')).rejects.toMatchObject({
      publicContext: { reason: INVOICE_REFUSAL.INSURANCE },
    });
    expect(state.payments).toHaveLength(0);
    expect(state.transactions).toBe(0);
  });
});
