import type { EntityManager } from 'typeorm';

import {
  assertSafeTransitionMetadata,
  recordTransition,
} from './finance-transitions';

const manager = () => {
  const query = jest.fn(async () => [{ id: 'row-1' }]);
  return { m: { query } as unknown as EntityManager, query };
};

describe('recordTransition', () => {
  it('writes one INSERT in the caller manager and returns the id', async () => {
    const { m, query } = manager();
    const id = await recordTransition(m, 't1', {
      entityType: 'treasury_adjustment',
      entityId: '00000000-0000-4000-8000-000000000001',
      fromStatus: 'PROPOSED',
      toStatus: 'APPROVED',
      actorId: 'u1',
      selfApproval: true,
      reason: 'ok',
      metadata: { amount: -20, accountId: 'a1' },
    });
    expect(id).toBe('row-1');
    expect(query).toHaveBeenCalledTimes(1);
    const params = (query.mock.calls[0] as unknown as [string, unknown[]])[1];
    expect(params).toEqual([
      't1',
      'treasury_adjustment',
      '00000000-0000-4000-8000-000000000001',
      'PROPOSED',
      'APPROVED',
      'u1',
      true,
      'ok',
      JSON.stringify({ amount: -20, accountId: 'a1' }),
    ]);
  });

  it('defaults selfApproval to false and a system actor to null', async () => {
    const { m, query } = manager();
    await recordTransition(m, 't1', {
      entityType: 'cash_closing',
      entityId: 'e',
      fromStatus: 'SUBMITTED',
      toStatus: 'APPROVED',
      actorId: null,
    });
    const params = (query.mock.calls[0] as unknown as [string, unknown[]])[1];
    expect(params[5]).toBeNull();
    expect(params[6]).toBe(false);
    expect(params[8]).toBeNull();
  });

  it('refuses an unknown entity type and an over-long status', async () => {
    const { m } = manager();
    await expect(
      recordTransition(m, 't1', {
        entityType: 'nope' as never,
        entityId: 'e',
        fromStatus: null,
        toStatus: null,
        actorId: null,
      }),
    ).rejects.toThrow(/unknown entity type/);
    await expect(
      recordTransition(m, 't1', {
        entityType: 'expense',
        entityId: 'e',
        fromStatus: null,
        toStatus: 'x'.repeat(25),
        actorId: null,
      }),
    ).rejects.toThrow(/status longer/);
  });
});

describe('assertSafeTransitionMetadata (NFR-004)', () => {
  it('accepts ids, statuses and amounts', () => {
    expect(() =>
      assertSafeTransitionMetadata({
        expenseId: 'e1',
        amount: 12.5,
        before: { limit: 0 },
        after: { limit: 300 },
        ids: ['a', 'b'],
        flag: true,
        none: null,
      }),
    ).not.toThrow();
    expect(() => assertSafeTransitionMetadata(null)).not.toThrow();
  });

  it.each([
    'iban',
    'accountNumber',
    'account_number',
    'bankName',
    'phone',
    'email',
    'patientName',
    'payeeBankDetails',
    'cardNumber',
  ])('refuses a %s key', (key) => {
    expect(() => assertSafeTransitionMetadata({ [key]: 'x' })).toThrow(
      /sensitive/,
    );
  });

  it('refuses sensitive keys nested inside values', () => {
    expect(() =>
      assertSafeTransitionMetadata({ after: { payee: { iban: 'SA00' } } }),
    ).toThrow(/sensitive/);
  });

  it('refuses long strings, deep nesting and functions', () => {
    expect(() =>
      assertSafeTransitionMetadata({ note: 'x'.repeat(201) }),
    ).toThrow(/too long/);
    expect(() =>
      assertSafeTransitionMetadata({ a: { b: { c: { d: 1 } } } }),
    ).toThrow(/nested too deeply/);
    expect(() =>
      assertSafeTransitionMetadata({ fn: (() => 1) as never }),
    ).toThrow(/unsupported/);
  });
});
