import { QueryRunner } from 'typeorm';
import { PgStatStatements1730142000000 } from './1730142000000-PgStatStatements';

/**
 * Unit coverage for the environment-safe decision tree (no DB — QueryRunner is
 * mocked). Observability must never fail a deploy, so every branch resolves.
 */
describe('PgStatStatements1730142000000 (unit — mocked QueryRunner)', () => {
  const PRELOADED = [{ libs: 'pg_stat_statements' }];

  type Answers = {
    installed?: unknown[];
    available?: unknown[];
    preload?: unknown[];
    createFails?: boolean;
  };

  function runner(answers: Answers, isTransactionActive = true) {
    const sql: string[] = [];
    const query = jest.fn(async (statement: string) => {
      sql.push(statement.replace(/\s+/g, ' ').trim());
      if (statement.includes('FROM pg_extension'))
        return answers.installed ?? [];
      if (statement.includes('FROM pg_available_extensions')) {
        return answers.available ?? [{ '?column?': 1 }];
      }
      if (statement.includes('shared_preload_libraries')) {
        return answers.preload ?? PRELOADED;
      }
      if (statement.startsWith('CREATE EXTENSION') && answers.createFails) {
        throw new Error('permission denied to create extension');
      }
      return [];
    });
    return {
      q: { query, isTransactionActive } as unknown as QueryRunner,
      sql,
    };
  }

  let warn: jest.SpyInstance;
  beforeEach(() => {
    warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  });
  afterEach(() => warn.mockRestore());

  it('already installed -> only the probe runs', async () => {
    const { q, sql } = runner({ installed: [{ x: 1 }] });
    await new PgStatStatements1730142000000().up(q);
    expect(sql).toHaveLength(1);
    expect(warn).not.toHaveBeenCalled();
  });

  it('not available -> warns and never issues CREATE EXTENSION', async () => {
    const { q, sql } = runner({ available: [] });
    await expect(
      new PgStatStatements1730142000000().up(q),
    ).resolves.toBeUndefined();
    expect(sql.some((s) => s.startsWith('CREATE EXTENSION'))).toBe(false);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('not available'));
  });

  it('not preloaded -> warns and never issues CREATE EXTENSION', async () => {
    const { q, sql } = runner({ preload: [{ libs: 'auto_explain' }] });
    await new PgStatStatements1730142000000().up(q);
    expect(sql.some((s) => s.startsWith('CREATE EXTENSION'))).toBe(false);
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('shared_preload_libraries'),
    );
  });

  it('available + preloaded -> creates it inside a savepoint', async () => {
    const { q, sql } = runner({});
    await new PgStatStatements1730142000000().up(q);
    expect(sql.slice(-3)).toEqual([
      'SAVEPOINT pg_stat_statements_create',
      'CREATE EXTENSION IF NOT EXISTS pg_stat_statements',
      'RELEASE SAVEPOINT pg_stat_statements_create',
    ]);
    expect(warn).not.toHaveBeenCalled();
  });

  it('privilege error -> rolls back to the savepoint, warns, does not throw', async () => {
    const { q, sql } = runner({ createFails: true });
    await expect(
      new PgStatStatements1730142000000().up(q),
    ).resolves.toBeUndefined();
    expect(sql).toContain('ROLLBACK TO SAVEPOINT pg_stat_statements_create');
    expect(sql).not.toContain('RELEASE SAVEPOINT pg_stat_statements_create');
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('enable-pg-stat-statements.sql'),
    );
  });

  it('outside a transaction -> no savepoint statements are issued', async () => {
    const { q, sql } = runner({}, false);
    await new PgStatStatements1730142000000().up(q);
    expect(sql.some((s) => s.includes('SAVEPOINT'))).toBe(false);
    expect(sql).toContain('CREATE EXTENSION IF NOT EXISTS pg_stat_statements');
  });

  it('down is a no-op', async () => {
    await expect(
      new PgStatStatements1730142000000().down(),
    ).resolves.toBeUndefined();
  });
});
