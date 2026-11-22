/**
 * Query-budget test helper (spec 018, T003 / the "minimum number of database
 * requests" requirement).
 *
 *   await expectQueryBudget(ds, () => service.summary(scope), 12);
 *
 * Counts the SQL statements a call issues through a TypeORM `DataSource`,
 * excluding transaction control (BEGIN / COMMIT / ROLLBACK / SAVEPOINT /
 * RELEASE SAVEPOINT / START TRANSACTION), and fails with the full list of
 * statements when the budget is exceeded.
 *
 * Counting is scoped with `AsyncLocalStorage`, so a call counts only the
 * statements issued from ITS async chain, even if other queries run
 * concurrently on the same DataSource. Only the TypeORM logger is observed —
 * never the pg driver's own internal traffic.
 *
 * Works in unit, real-data and e2e specs: any object exposing a mutable
 * `logger` (a `DataSource`, or a test double) can be instrumented.
 */
import { AsyncLocalStorage } from 'node:async_hooks';

import type { Logger, QueryRunner } from 'typeorm';

/** Transaction-control statements are not "database requests" for budget purposes. */
const TRANSACTION_CONTROL =
  /^\s*(BEGIN|START\s+TRANSACTION|COMMIT|ROLLBACK|SAVEPOINT|RELEASE\s+SAVEPOINT|ROLLBACK\s+TO\s+SAVEPOINT)\b/i;

export const isTransactionControl = (sql: string): boolean =>
  TRANSACTION_CONTROL.test(sql);

export interface Instrumentable {
  logger: Logger;
}

const als = new AsyncLocalStorage<string[]>();
const installed = new WeakSet<object>();
/**
 * Set only by {@link countQueriesAcrossRequests}: an HTTP request made through
 * supertest runs in the server's async context, not the caller's, so the
 * per-call AsyncLocalStorage scope cannot see it. A single process-wide window
 * (sequential use only) covers that case.
 */
let globalWindow: string[] | null = null;

/** Idempotently wraps `target.logger` so statements are recorded into the active scope. */
export function installQueryCounter(target: Instrumentable): void {
  if (installed.has(target)) return;
  installed.add(target);
  const original = target.logger;
  const counting: Logger = {
    logQuery(query: string, parameters?: unknown[], queryRunner?: QueryRunner) {
      const scope = als.getStore() ?? globalWindow;
      if (scope && !isTransactionControl(query)) scope.push(query);
      original?.logQuery?.(query, parameters, queryRunner);
    },
    logQueryError: (...a) => original?.logQueryError?.(...a),
    logQuerySlow: (...a) => original?.logQuerySlow?.(...a),
    logSchemaBuild: (...a) => original?.logSchemaBuild?.(...a),
    logMigration: (...a) => original?.logMigration?.(...a),
    log: (...a) => original?.log?.(...a),
  };
  target.logger = counting;
}

export interface CountedCall<T> {
  result: T;
  /** The statements issued by the call, in order (transaction control excluded). */
  statements: string[];
}

/** Runs `fn` and returns its result with every statement it issued. */
export async function countQueries<T>(
  target: Instrumentable,
  fn: () => Promise<T>,
): Promise<CountedCall<T>> {
  installQueryCounter(target);
  const statements: string[] = [];
  const result = await als.run(statements, fn);
  return { result, statements };
}

/**
 * Runs `fn` and fails when it issued more than `max` statements. The failure
 * message lists them, so an N+1 shows up as a repeated statement.
 */
export async function expectQueryBudget<T>(
  target: Instrumentable,
  fn: () => Promise<T>,
  max: number,
): Promise<T> {
  const { result, statements } = await countQueries(target, fn);
  if (statements.length > max) {
    const list = statements
      .map(
        (s, i) => `  ${i + 1}. ${s.replace(/\s+/g, ' ').trim().slice(0, 200)}`,
      )
      .join('\n');
    throw new Error(
      `Query budget exceeded: ${statements.length} statements, budget ${max}.\n${list}`,
    );
  }
  return result;
}

/**
 * Like {@link countQueries}, for a call that reaches the database through an
 * HTTP request to the app under test (supertest). Counts EVERY statement the
 * process issues while `fn` runs, so run it sequentially — never alongside other
 * database work — and warm the principal / membership caches first if the
 * comparison must be exact.
 */
export async function countQueriesAcrossRequests<T>(
  target: Instrumentable,
  fn: () => Promise<T>,
): Promise<CountedCall<T>> {
  installQueryCounter(target);
  if (globalWindow)
    throw new Error('countQueriesAcrossRequests cannot be nested');
  const statements: string[] = [];
  globalWindow = statements;
  try {
    const result = await fn();
    return { result, statements };
  } finally {
    globalWindow = null;
  }
}
