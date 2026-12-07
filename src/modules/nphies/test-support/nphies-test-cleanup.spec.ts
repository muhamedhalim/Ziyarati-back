import * as ddlPolicy from '../../../config/schema-ddl-policy';
import {
  FINANCE_TABLES,
  NPHIES_GUARD_TRIGGERS,
} from '../../data-governance/finance-immutable-tables';
import { removeSyntheticNphiesRows } from './nphies-test-cleanup';

/**
 * A deadlock during cleanup left the evidence data key behind and failed the NPHIES suites that ran after it
 * (CI run 46628356918). The cleanup transaction is retried on a deadlock, and on nothing else.
 */
const failing = (code: string) => Object.assign(new Error(code), { code });

const run = (...outcomes: Array<Error | null>) => {
  const transaction = jest.fn(() => {
    const next = outcomes.shift();
    return next ? Promise.reject(next) : Promise.resolve();
  });
  const done = removeSyntheticNphiesRows({ transaction } as any, async () => {});
  return { transaction, done };
};

describe('removeSyntheticNphiesRows', () => {
  it('runs the cleanup again after a deadlock', async () => {
    const { transaction, done } = run(failing('40P01'), null);
    await expect(done).resolves.toBeUndefined();
    expect(transaction).toHaveBeenCalledTimes(2);
  });

  it('locks only NPHIES tables, never a finance table another spec is writing', async () => {
    const statements: string[] = [];
    const query = jest.fn((sql: string) => {
      statements.push(sql);
      return Promise.resolve([{ found: 1 }]); // every "trigger exists" probe finds it
    });
    const owner = jest
      .spyOn(ddlPolicy, 'assertCanSwitchGuardTriggers')
      .mockResolvedValue(undefined);

    await removeSyntheticNphiesRows(
      { transaction: (fn: any) => fn({ query }) } as any,
      async () => {},
    );
    owner.mockRestore();

    const switched = statements
      .filter((s) => s.includes('DISABLE TRIGGER'))
      .map((s) => /ALTER TABLE "([^"]+)"/.exec(s)![1]);
    expect(switched.length).toBeGreaterThan(0);
    expect(switched).toEqual(NPHIES_GUARD_TRIGGERS.map((g) => g.table));
    expect(switched.filter((t) => FINANCE_TABLES.includes(t))).toEqual([]);
  });

  it('does not retry any other database error', async () => {
    const { transaction, done } = run(failing('23503'), null);
    await expect(done).rejects.toThrow('23503');
    expect(transaction).toHaveBeenCalledTimes(1);
  });

  it('gives up after five deadlocks', async () => {
    const { transaction, done } = run(
      ...Array.from({ length: 6 }, () => failing('40P01')),
    );
    await expect(done).rejects.toThrow('40P01');
    expect(transaction).toHaveBeenCalledTimes(5);
  });
});
