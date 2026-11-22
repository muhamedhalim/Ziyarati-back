import 'reflect-metadata';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';

import {
  IsFinanceAmount,
  IsFinanceDate,
  IsReasonText,
  IsSupportedCurrency,
  isFinanceAmount,
  isFinanceDate,
} from './finance.validators';

describe('isFinanceAmount', () => {
  it.each(['1', '0.01', '12.30', '999999999999.99', 10, 12.5, 0.1 + 0.2 - 0.2])(
    'accepts %p',
    (v) => expect(isFinanceAmount(v)).toBe(true),
  );
  it.each([
    '0',
    0,
    '-5',
    -5,
    '1.234',
    1.234,
    '1000000000000',
    1_000_000_000_000,
    'abc',
    '',
    null,
    undefined,
    NaN,
    Infinity,
    '1e3',
    ' 5',
  ])('refuses %p', (v) => expect(isFinanceAmount(v)).toBe(false));

  it('signed accepts negatives but never zero', () => {
    expect(isFinanceAmount('-20.50', { signed: true })).toBe(true);
    expect(isFinanceAmount(20, { signed: true })).toBe(true);
    expect(isFinanceAmount('0', { signed: true })).toBe(false);
    expect(isFinanceAmount('-1.234', { signed: true })).toBe(false);
  });
});

describe('isFinanceDate', () => {
  const now = new Date('2026-11-18T10:00:00Z');
  it('accepts today, the past and tomorrow (clock skew)', () => {
    expect(isFinanceDate('2026-11-18', { now })).toBe(true);
    expect(isFinanceDate('2020-01-31', { now })).toBe(true);
    expect(isFinanceDate('2026-11-19', { now })).toBe(true);
  });
  it('refuses the day after tomorrow', () => {
    expect(isFinanceDate('2026-11-20', { now })).toBe(false);
  });
  it('allowFuture lifts the limit (due dates)', () => {
    expect(isFinanceDate('2027-06-01', { now, allowFuture: true })).toBe(true);
  });
  it.each([
    '2026-02-30',
    '2026-13-01',
    '18-11-2026',
    '2026-11-18T00:00:00Z',
    '',
    5,
    null,
  ])('refuses malformed %p', (v) =>
    expect(isFinanceDate(v, { now })).toBe(false),
  );
  it('accepts a leap day only in a leap year', () => {
    expect(isFinanceDate('2024-02-29', { now })).toBe(true);
    expect(isFinanceDate('2026-02-29', { now })).toBe(false);
  });
});

class Dto {
  @IsFinanceAmount()
  amount!: unknown;

  @IsFinanceDate({ allowFuture: true })
  dueOn!: unknown;

  @IsSupportedCurrency()
  currency!: string;

  @IsReasonText()
  reason!: string;
}

const run = async (plain: Record<string, unknown>) =>
  (await validate(plainToInstance(Dto, plain))).map((e) => e.property).sort();

describe('finance decorators on a DTO', () => {
  const ok = {
    amount: '10.50',
    dueOn: '2027-01-01',
    currency: ' sar ',
    reason: '  rent  ',
  };

  it('accepts a valid body', async () => {
    expect(await run(ok)).toEqual([]);
  });
  it('normalises currency and reason', () => {
    const dto = plainToInstance(Dto, ok);
    expect(dto.currency).toBe('SAR');
    expect(dto.reason).toBe('rent');
  });
  it('refuses each bad field', async () => {
    expect(await run({ ...ok, amount: '1.234' })).toEqual(['amount']);
    expect(await run({ ...ok, dueOn: '2026-02-30' })).toEqual(['dueOn']);
    expect(await run({ ...ok, currency: 'KWD' })).toEqual(['currency']);
    expect(await run({ ...ok, reason: 'ab' })).toEqual(['reason']);
    expect(await run({ ...ok, reason: 'x'.repeat(501) })).toEqual(['reason']);
  });
});
