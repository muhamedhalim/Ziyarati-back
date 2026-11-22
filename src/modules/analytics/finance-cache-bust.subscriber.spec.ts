import type { DataSource, EntityManager, QueryRunner } from 'typeorm';

import {
  scheduleFinanceCacheBust,
  setFinanceCacheBustHandler,
} from '../finance-periods/finance-cache-bust';
import type { AnalyticsCacheService } from './analytics-cache.service';
import { FinanceCacheBustSubscriber } from './finance-cache-bust.subscriber';

const runner = (active: boolean): QueryRunner =>
  ({ isTransactionActive: active }) as unknown as QueryRunner;
const managerOf = (qr?: QueryRunner): EntityManager =>
  ({ queryRunner: qr }) as unknown as EntityManager;

describe('finance cache bust (post-commit, plain-function write paths)', () => {
  let bust: jest.Mock;
  let subscriber: FinanceCacheBustSubscriber;
  let dataSource: { subscribers: unknown[] };

  beforeEach(() => {
    bust = jest.fn().mockResolvedValue(undefined);
    dataSource = { subscribers: [] };
    subscriber = new FinanceCacheBustSubscriber(
      { bustFinance: bust } as unknown as AnalyticsCacheService,
      dataSource as unknown as DataSource,
    );
  });
  afterEach(() => setFinanceCacheBustHandler(null));

  it('registers itself as a TypeORM subscriber', () => {
    expect(dataSource.subscribers).toContain(subscriber);
  });

  it('inside a transaction: nothing happens until the outermost commit, then once per tenant', () => {
    const qr = runner(true);
    const m = managerOf(qr);
    scheduleFinanceCacheBust(m, 't1');
    scheduleFinanceCacheBust(m, 't1');
    scheduleFinanceCacheBust(m, 't2');
    expect(bust).not.toHaveBeenCalled();

    // a nested SAVEPOINT release keeps the transaction active: still nothing
    subscriber.afterTransactionCommit({ queryRunner: qr } as never);
    expect(bust).not.toHaveBeenCalled();

    // the outermost COMMIT ends the transaction
    (qr as { isTransactionActive: boolean }).isTransactionActive = false;
    subscriber.afterTransactionCommit({ queryRunner: qr } as never);
    expect(bust.mock.calls.map((c) => c[0]).sort()).toEqual(['t1', 't2']);
  });

  it('a rollback discards the schedule: a rolled-back write must not bust the cache', () => {
    const qr = runner(true);
    scheduleFinanceCacheBust(managerOf(qr), 't1');
    (qr as { isTransactionActive: boolean }).isTransactionActive = false;
    subscriber.afterTransactionRollback({ queryRunner: qr } as never);
    subscriber.afterTransactionCommit({ queryRunner: qr } as never);
    expect(bust).not.toHaveBeenCalled();
  });

  it('a nested rollback keeps the schedule (an extra bust is harmless, a missed one is not)', () => {
    const qr = runner(true);
    scheduleFinanceCacheBust(managerOf(qr), 't1');
    subscriber.afterTransactionRollback({ queryRunner: qr } as never); // still active
    (qr as { isTransactionActive: boolean }).isTransactionActive = false;
    subscriber.afterTransactionCommit({ queryRunner: qr } as never);
    expect(bust).toHaveBeenCalledWith('t1');
  });

  it('outside a transaction the write is already committed, so the bust is immediate', () => {
    scheduleFinanceCacheBust(managerOf(undefined), 't1');
    scheduleFinanceCacheBust(managerOf(runner(false)), 't2');
    expect(bust.mock.calls.map((c) => c[0])).toEqual(['t1', 't2']);
  });

  it('a failing or throwing handler never breaks the write path', () => {
    setFinanceCacheBustHandler(() => {
      throw new Error('redis down');
    });
    expect(() =>
      scheduleFinanceCacheBust(managerOf(undefined), 't1'),
    ).not.toThrow();
    setFinanceCacheBustHandler(() => Promise.reject(new Error('redis down')));
    expect(() =>
      scheduleFinanceCacheBust(managerOf(undefined), 't1'),
    ).not.toThrow();
  });

  it('with no handler registered (a process without analytics) scheduling is a no-op', () => {
    setFinanceCacheBustHandler(null);
    expect(() =>
      scheduleFinanceCacheBust(managerOf(runner(true)), 't1'),
    ).not.toThrow();
  });
});
