/**
 * Regression for CI run 41714356744 (`quality / e2e`): `integration-api.e2e-spec.ts` passed all of its
 * tests and then failed in `afterAll` with `FK_api_logs_api_key_id`, because a fire-and-forget `api_logs`
 * row for the suite's last request landed between `DELETE FROM api_logs` and `DELETE FROM api_keys`.
 * No database needed: the DataSource is a scripted fake that reproduces exactly that interleaving.
 */
import { API_LOG_KEY_FK, deleteTenantApiKeys } from '../utils/api-key-teardown';

const TENANT = '3e582f4c-fc98-4257-9c39-0b217180bd63';

/** What TypeORM throws for a Postgres FK violation: a QueryFailedError carrying the driver error. */
const fkViolation = (constraint: string) =>
  Object.assign(
    new Error(
      `update or delete on table "api_keys" violates foreign key constraint "${constraint}"`,
    ),
    {
      driverError: { code: '23503', constraint },
    },
  );

/** A fake `query` that records every statement and lets a test script the outcome of each. */
function fakeDb(script: Array<(sql: string) => unknown>) {
  const calls: Array<{ sql: string; params: unknown[] }> = [];
  const query = jest.fn(async (sql: string, params: unknown[] = []) => {
    calls.push({ sql, params });
    const step = script[calls.length - 1];
    return step ? step(sql) : [];
  });
  return { ds: { query } as never, calls, query };
}

const isLogs = (sql: string) => sql.includes('FROM api_logs');
const isKeys = (sql: string) => sql.includes('FROM api_keys');
const throwFk = () => {
  throw fkViolation(API_LOG_KEY_FK);
};

describe('deleteTenantApiKeys', () => {
  it('deletes the logs, then the keys, when nothing races', async () => {
    const { ds, calls } = fakeDb([]);
    await deleteTenantApiKeys(ds, TENANT, { retryDelayMs: 0 });
    expect(
      calls.map((c) => (isLogs(c.sql) ? 'logs' : isKeys(c.sql) ? 'keys' : '?')),
    ).toEqual(['logs', 'keys']);
    expect(calls.every((c) => c.params[0] === TENANT)).toBe(true);
  });

  it('survives an api_logs row that lands between the two deletes (the CI failure)', async () => {
    // attempt 1: logs ok, keys blocked by the late row; attempt 2: the sweep removes it, keys ok.
    const { ds, calls } = fakeDb([() => [], throwFk, () => [], () => []]);
    await expect(
      deleteTenantApiKeys(ds, TENANT, { retryDelayMs: 0 }),
    ).resolves.toBeUndefined();
    expect(calls.map((c) => (isLogs(c.sql) ? 'logs' : 'keys'))).toEqual([
      'logs',
      'keys',
      'logs',
      'keys',
    ]);
  });

  it('stays tenant-scoped on every statement, retries included', async () => {
    const { ds, calls } = fakeDb([() => [], throwFk, () => [], () => []]);
    await deleteTenantApiKeys(ds, TENANT, { retryDelayMs: 0 });
    expect(calls).toHaveLength(4);
    for (const c of calls) {
      expect(c.sql).toContain(`"tenantId" = $1`);
      expect(c.params).toEqual([TENANT]);
    }
  });

  it('still fails loudly, naming the constraint, when rows keep arriving past the last attempt', async () => {
    const script = Array.from({ length: 6 }, () => [() => [], throwFk]).flat();
    const { ds, query } = fakeDb(script);
    await expect(
      deleteTenantApiKeys(ds, TENANT, { attempts: 3, retryDelayMs: 0 }),
    ).rejects.toThrow(API_LOG_KEY_FK);
    expect(query).toHaveBeenCalledTimes(6); // 3 attempts x (logs + keys), no more
  });

  it('does NOT retry a different foreign key', async () => {
    const other = () => {
      throw fkViolation('FK_something_else');
    };
    const { ds, query } = fakeDb([() => [], other]);
    await expect(
      deleteTenantApiKeys(ds, TENANT, { retryDelayMs: 0 }),
    ).rejects.toThrow('FK_something_else');
    expect(query).toHaveBeenCalledTimes(2);
  });

  it('does NOT retry a non-FK error (e.g. a dropped connection)', async () => {
    const boom = () => {
      throw new Error('Connection terminated unexpectedly');
    };
    const { ds, query } = fakeDb([() => [], boom]);
    await expect(
      deleteTenantApiKeys(ds, TENANT, { retryDelayMs: 0 }),
    ).rejects.toThrow('Connection terminated');
    expect(query).toHaveBeenCalledTimes(2);
  });

  it('does not swallow a failure of the api_logs delete itself', async () => {
    const boom = () => {
      throw new Error('permission denied for table api_logs');
    };
    const { ds, query } = fakeDb([boom]);
    await expect(
      deleteTenantApiKeys(ds, TENANT, { retryDelayMs: 0 }),
    ).rejects.toThrow('permission denied');
    expect(query).toHaveBeenCalledTimes(1);
  });
});
