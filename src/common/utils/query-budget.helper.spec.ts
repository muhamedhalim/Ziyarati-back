import type { Logger } from 'typeorm';

import {
  countQueries,
  countQueriesAcrossRequests,
  expectQueryBudget,
  isTransactionControl,
  type Instrumentable,
} from '../../../test/helpers/query-budget';

/** A stand-in DataSource: every `query` call goes through the logger like TypeORM's runner does. */
function fakeDataSource(seen: string[] = []) {
  const original: Logger = {
    logQuery: (q: string) => void seen.push(q),
    logQueryError: () => undefined,
    logQuerySlow: () => undefined,
    logSchemaBuild: () => undefined,
    logMigration: () => undefined,
    log: () => undefined,
  };
  const ds: Instrumentable & { query(sql: string): Promise<void> } = {
    logger: original,
    async query(sql: string) {
      await Promise.resolve();
      ds.logger.logQuery(sql, []);
    },
  };
  return { ds, seen };
}

describe('query-budget helper', () => {
  it('counts a known two-query call and excludes transaction control', async () => {
    const { ds } = fakeDataSource();
    const { statements } = await countQueries(ds, async () => {
      await ds.query('BEGIN');
      await ds.query('SELECT 1');
      await ds.query('SAVEPOINT s1');
      await ds.query('SELECT 2');
      await ds.query('RELEASE SAVEPOINT s1');
      await ds.query('COMMIT');
    });
    expect(statements).toEqual(['SELECT 1', 'SELECT 2']);
  });

  it('passes within budget and returns the call result', async () => {
    const { ds } = fakeDataSource();
    await expect(
      expectQueryBudget(
        ds,
        async () => {
          await ds.query('SELECT 1');
          await ds.query('SELECT 2');
          return 'done';
        },
        2,
      ),
    ).resolves.toBe('done');
  });

  it('fails with the executed SQL when the budget is exceeded (an N+1 is visible)', async () => {
    const { ds } = fakeDataSource();
    const run = expectQueryBudget(
      ds,
      async () => {
        for (let i = 0; i < 5; i++)
          await ds.query(`SELECT * FROM t WHERE id = ${i}`);
      },
      2,
    );
    await expect(run).rejects.toThrow(/5 statements, budget 2/);
    await expect(run).rejects.toThrow(/SELECT \* FROM t WHERE id = 4/);
  });

  it('counts only its own async chain when calls run concurrently', async () => {
    const { ds } = fakeDataSource();
    const [a, b] = await Promise.all([
      countQueries(ds, async () => {
        await ds.query('A1');
        await ds.query('A2');
      }),
      countQueries(ds, async () => {
        await ds.query('B1');
      }),
    ]);
    expect(a.statements).toEqual(['A1', 'A2']);
    expect(b.statements).toEqual(['B1']);
  });

  it('keeps the original logger working and instruments only once', async () => {
    const { ds, seen } = fakeDataSource();
    await countQueries(ds, () => ds.query('SELECT 1'));
    await countQueries(ds, () => ds.query('SELECT 2'));
    expect(seen).toEqual(['SELECT 1', 'SELECT 2']);
  });

  it('ignores statements issued outside any counted call', async () => {
    const { ds } = fakeDataSource();
    await ds.query('SELECT outside');
    const { statements } = await countQueries(ds, () =>
      ds.query('SELECT inside'),
    );
    expect(statements).toEqual(['SELECT inside']);
  });

  it.each([
    ['BEGIN', true],
    ['  commit', true],
    ['START TRANSACTION', true],
    ['SAVEPOINT typeorm_1', true],
    ['RELEASE SAVEPOINT typeorm_1', true],
    ['ROLLBACK TO SAVEPOINT x', true],
    ['SELECT 1', false],
    ['INSERT INTO commits VALUES (1)', false],
  ])('isTransactionControl(%p) = %p', (sql, expected) => {
    expect(isTransactionControl(sql)).toBe(expected);
  });
});

describe('countQueriesAcrossRequests (HTTP-driven calls)', () => {
  it('counts statements issued from a different async context (like a server handler)', async () => {
    const { ds } = fakeDataSource();
    // Simulates the HTTP server: the "handler" runs detached from the caller's async chain.
    const handler = () =>
      new Promise<void>((resolve) => {
        setImmediate(() => {
          void (async () => {
            await ds.query('BEGIN');
            await ds.query('SELECT principal');
            await ds.query('SELECT rows');
            await ds.query('COMMIT');
            resolve();
          })();
        });
      });
    const { statements } = await countQueriesAcrossRequests(ds, handler);
    expect(statements).toEqual(['SELECT principal', 'SELECT rows']);
  });

  it('cannot be nested', async () => {
    const { ds } = fakeDataSource();
    await expect(
      countQueriesAcrossRequests(ds, () =>
        countQueriesAcrossRequests(ds, async () => undefined),
      ),
    ).rejects.toThrow(/cannot be nested/);
  });

  it('releases the window even when the call throws', async () => {
    const { ds } = fakeDataSource();
    await expect(
      countQueriesAcrossRequests(ds, async () => {
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');
    const { statements } = await countQueriesAcrossRequests(ds, () =>
      ds.query('SELECT 1'),
    );
    expect(statements).toEqual(['SELECT 1']);
  });
});
