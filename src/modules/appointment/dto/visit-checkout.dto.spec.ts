import 'reflect-metadata';
import { GlobalValidationPipe } from '../../../common/pipes/global-validation.pipe';
import { QueryInvoicesDto } from '../../payments/dto/query-invoices.dto';
import { cardTypeOf } from '../../payments/card-types';
import { RecordInvoicePaymentDto } from './visit-checkout.dto';

const pipe = new GlobalValidationPipe();
const run = (body: unknown) =>
  pipe.transform(body, { type: 'body', metatype: RecordInvoicePaymentDto });

describe('counter payment body — cash tender and card type', () => {
  it('cash needs the amount received; card needs one of the four card types', async () => {
    await expect(
      run({ method: 'cash', amount: '100.00', amountReceived: '150.00' }),
    ).resolves.toMatchObject({ amountReceived: '150.00' });
    for (const cardType of ['mada', 'gcc', 'visa', 'mastercard']) {
      await expect(
        run({ method: 'card', amount: '100.00', cardType }),
      ).resolves.toMatchObject({ cardType });
    }
  });

  it.each([
    ['cash without the amount received', { method: 'cash', amount: '100' }],
    ['a card without a card type', { method: 'card', amount: '100' }],
    [
      'an unknown card type',
      { method: 'card', amount: '100', cardType: 'amex' },
    ],
    [
      'three decimals of cash',
      { method: 'cash', amount: '100', amountReceived: '100.001' },
    ],
    [
      'a client-computed change',
      { method: 'cash', amount: '100', amountReceived: '100', changeDue: '0' },
    ],
  ])('rejects %s (400)', async (_name, body) => {
    await expect(run(body)).rejects.toMatchObject({ status: 400 });
  });
});

describe('invoice list cardType filter', () => {
  const query = (q: unknown) =>
    pipe.transform(q, { type: 'query', metatype: QueryInvoicesDto });

  it('accepts the four types and rejects anything else', async () => {
    for (const cardType of ['mada', 'gcc', 'visa', 'mastercard']) {
      await expect(query({ cardType })).resolves.toMatchObject({ cardType });
    }
    await expect(query({ cardType: "visa' OR 1=1" })).rejects.toMatchObject({
      status: 400,
    });
  });
});

describe('cardTypeOf — counter selection or gateway scheme', () => {
  const online = (payment_method: string) =>
    cardTypeOf({ gateway: 'tap', payment_method, card_type: null });

  it('classifies online payments by the scheme the gateway reported', () => {
    expect(online('mada')).toBe('mada');
    expect(online('VISA')).toBe('visa');
    expect(online('mastercard')).toBe('mastercard');
    expect(online('knet')).toBe('gcc');
    expect(online('amex')).toBeNull();
  });

  it('reads only the stored selection of a counter payment', () => {
    const counter = { gateway: 'counter', payment_method: 'card' };
    expect(cardTypeOf({ ...counter, card_type: 'gcc' })).toBe('gcc');
    // Recorded before card types existed.
    expect(cardTypeOf({ ...counter, card_type: null })).toBeNull();
  });
});
