/**
 * Split payment — the rules that refuse a request before any database read:
 * the line set itself, and the request shape the validation pipe accepts.
 * (What is recorded is pinned against a real database in
 * `test/split-payment.e2e-spec.ts`.)
 */
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import type { EntityManager } from 'typeorm';

import { RecordInvoicePaymentDto } from '../appointment/dto/visit-checkout.dto';
import {
  recordSplitPayment,
  MAX_SPLIT_LINES,
  type SplitPaymentLine,
} from './invoice-collection';

const query = jest.fn();
const manager = { query } as unknown as EntityManager;

const run = (lines: SplitPaymentLine[]) =>
  recordSplitPayment(manager, {
    tenantId: 't',
    invoiceId: 'i',
    lines,
    idempotencyKey: 'k',
    actorUserId: null,
  });

const cash: SplitPaymentLine = {
  method: 'cash',
  amount: 500,
  amountReceived: 500,
};
const visa: SplitPaymentLine = {
  method: 'card',
  amount: 500,
  cardType: 'visa',
};

describe('recordSplitPayment — refused before the database is read', () => {
  beforeEach(() => query.mockReset());

  it.each<[string, SplitPaymentLine[], string]>([
    ['one line', [visa], 'SPLIT_INVALID_LINES'],
    [
      'too many lines',
      Array.from({ length: MAX_SPLIT_LINES + 1 }, () => visa),
      'SPLIT_INVALID_LINES',
    ],
    [
      'an unknown method',
      [{ method: 'bitcoin' as never, amount: 1 }, visa],
      'SPLIT_INVALID_LINES',
    ],
    ['a zero amount', [{ ...cash, amount: 0 }, visa], 'INVALID_PAYMENT_AMOUNT'],
    [
      'a negative amount',
      [{ ...cash, amount: -5 }, visa],
      'INVALID_PAYMENT_AMOUNT',
    ],
    [
      'a card without a type',
      [{ method: 'card', amount: 1 }, cash],
      'INVALID_TENDER',
    ],
    [
      'a bank account on cash',
      [{ ...cash, treasuryAccountId: 'a' }, visa],
      'INVALID_TENDER',
    ],
    [
      'cash received on a card',
      [{ ...visa, amountReceived: 500 }, cash],
      'INVALID_TENDER',
    ],
    ['the same card type twice', [visa, visa], 'SPLIT_DUPLICATE_METHOD'],
    ['cash twice', [cash, cash], 'SPLIT_DUPLICATE_METHOD'],
  ])('%s', async (_label, lines, reason) => {
    await expect(run(lines)).rejects.toMatchObject({
      publicContext: { reason },
    });
    expect(query).not.toHaveBeenCalled();
  });
});

describe('RecordInvoicePaymentDto — single or split', () => {
  const errorsFor = async (body: object) =>
    (
      await validate(plainToInstance(RecordInvoicePaymentDto, body), {
        whitelist: true,
        forbidNonWhitelisted: true,
      })
    ).map((e) => e.property);

  const lines = [
    { method: 'cash', amount: '500.00', amountReceived: '500.00' },
    { method: 'card', amount: '500.00', cardType: 'visa' },
  ];

  it('accepts a single payment exactly as before', async () => {
    expect(
      await errorsFor({ method: 'card', amount: '10.00', cardType: 'mada' }),
    ).toEqual([]);
  });

  it('a single payment still needs its method and amount', async () => {
    expect((await errorsFor({})).sort()).toEqual(['amount', 'method']);
    expect((await errorsFor({ payments: null })).sort()).toEqual([
      'amount',
      'method',
    ]);
  });

  it('accepts a split without the single-payment fields', async () => {
    expect(await errorsFor({ payments: lines })).toEqual([]);
  });

  it.each([
    ['a single line', [lines[1]]],
    ['no method', [{ amount: '1.00' }, lines[1]]],
    ['a negative amount', [{ ...lines[1], amount: '-1' }, lines[0]]],
    ['three decimals', [{ ...lines[1], amount: '1.005' }, lines[0]]],
    [
      'cash without what was handed over',
      [{ method: 'cash', amount: '1.00' }, lines[1]],
    ],
    ['a card without a type', [{ method: 'card', amount: '1.00' }, lines[0]]],
    [
      'an account that is not an id',
      [{ ...lines[1], treasuryAccountId: 'x' }, lines[0]],
    ],
    ['a client-stated total', [{ ...lines[1], total: 1 }, lines[0]]],
  ])('refuses %s', async (_label, payments) => {
    expect(await errorsFor({ payments })).toEqual(['payments']);
  });
});
