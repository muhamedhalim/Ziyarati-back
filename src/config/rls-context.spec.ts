import type { QueryRunner } from 'typeorm';

import { ROLE } from '../rbac/rbac.constants';
import {
  getRlsContext,
  TenantContextService,
  withRlsScope,
  type RlsContext,
} from '../core/tenant-context/tenant-context.service';
import {
  installRlsContext,
  pilotTableIn,
  RLS_PILOT_TABLES,
  rlsContextEnabled,
  rlsKey,
  RlsContextSubscriber,
} from './rls-context';

/**
 * RLS phase 0 hook, with a fake connection: what it sends, when, and when it
 * stays quiet. The same behaviour against a real Postgres is proven by
 * `rls-context.pg.spec.ts`.
 */
class FakeClient {
  readonly sent: unknown[][] = [];
  async query(_sql: string, params: unknown[]): Promise<unknown> {
    this.sent.push(params);
    return [];
  }
}

function runner(client: FakeClient, inTx = false) {
  return {
    databaseConnection: client,
    isTransactionActive: inTx,
  } as unknown as QueryRunner & { isTransactionActive: boolean };
}

describe('RlsContextSubscriber', () => {
  let ctx: RlsContext;
  let unscoped: string[];
  let sets: string[];
  let sub: RlsContextSubscriber;

  const q = (r: QueryRunner, query: string) =>
    sub.beforeQuery({ queryRunner: r, query } as never);

  beforeEach(() => {
    ctx = { tenantId: 't-1', scope: null };
    unscoped = [];
    sets = [];
    sub = new RlsContextSubscriber({
      read: () => ctx,
      onSet: (mode) => sets.push(mode),
      onUnscoped: (table) => unscoped.push(table),
    });
  });

  it('sets the session value once per connection while it does not change', async () => {
    const c = new FakeClient();
    const r = runner(c);
    await q(r, 'SELECT 1');
    await q(r, 'SELECT 2');
    expect(c.sent).toEqual([['t-1', '', false]]);
    expect(sets).toEqual(['session']);
  });

  it('re-sets when the same pooled connection serves another tenant', async () => {
    const c = new FakeClient();
    const r = runner(c);
    await q(r, 'SELECT 1');
    ctx = { tenantId: 't-2', scope: null };
    await q(r, 'SELECT 1');
    ctx = { tenantId: null, scope: null };
    await q(r, 'SELECT 1');
    expect(c.sent).toEqual([
      ['t-1', '', false],
      ['t-2', '', false],
      ['', '', false],
    ]);
  });

  it('remembers each connection separately', async () => {
    const a = new FakeClient();
    const b = new FakeClient();
    await q(runner(a), 'SELECT 1');
    await q(runner(b), 'SELECT 1');
    expect(a.sent).toHaveLength(1);
    expect(b.sent).toHaveLength(1);
  });

  it('never precedes transaction control (SET TRANSACTION must come first)', async () => {
    const c = new FakeClient();
    const r = runner(c, true);
    for (const sql of [
      'START TRANSACTION',
      'SET TRANSACTION ISOLATION LEVEL SERIALIZABLE',
      'SAVEPOINT typeorm_1',
      'RELEASE SAVEPOINT typeorm_1',
      'ROLLBACK TO SAVEPOINT typeorm_1',
      'COMMIT',
      'ROLLBACK',
    ]) {
      await q(r, sql);
    }
    expect(c.sent).toEqual([]);
  });

  it('sets a transaction-local value inside a transaction and forgets it at the end', async () => {
    const c = new FakeClient();
    await q(runner(c), 'SELECT 1'); // session = t-1
    ctx = { tenantId: 't-2', scope: null };
    const tx = runner(c, true);
    await q(tx, 'SELECT 1');
    await q(tx, 'SELECT 2');
    expect(c.sent).toEqual([
      ['t-1', '', false],
      ['t-2', '', true],
    ]);

    // COMMIT: the local value is gone, the session still says t-1.
    sub.afterTransactionCommit({ queryRunner: runner(c, false) } as never);
    await q(runner(c), 'SELECT 3');
    expect(c.sent[2]).toEqual(['t-2', '', false]);
    expect(sets).toEqual(['session', 'local', 'session']);
  });

  it('skips the local set when the session value already matches', async () => {
    const c = new FakeClient();
    await q(runner(c), 'SELECT 1');
    await q(runner(c, true), 'SELECT 1');
    expect(c.sent).toHaveLength(1);
  });

  it('a rollback to a savepoint makes the local value unknown', async () => {
    const c = new FakeClient();
    ctx = { tenantId: 't-2', scope: null };
    const tx = runner(c, true);
    await q(tx, 'SELECT 1');
    sub.afterTransactionRollback({ queryRunner: runner(c, true) } as never);
    await q(tx, 'SELECT 2');
    expect(c.sent).toEqual([
      ['t-2', '', true],
      ['t-2', '', true],
    ]);
  });

  it('raw transaction control outside TypeORM makes the session value unknown', async () => {
    const c = new FakeClient();
    const r = runner(c);
    await q(r, 'SELECT 1');
    await q(r, 'BEGIN');
    await q(r, 'SELECT 1');
    await q(r, 'ROLLBACK');
    await q(r, 'SELECT 1');
    expect(c.sent).toEqual([
      ['t-1', '', false],
      ['t-1', '', false],
      ['t-1', '', false],
    ]);
  });

  it('sends the scope for cross-tenant code', async () => {
    const c = new FakeClient();
    ctx = { tenantId: null, scope: 'platform' };
    await q(runner(c), 'SELECT 1');
    expect(c.sent).toEqual([['', 'platform', false]]);
  });

  it('does nothing before the runner holds a connection', async () => {
    await expect(
      sub.beforeQuery({
        queryRunner: { isTransactionActive: false },
        query: 'SELECT 1',
      } as never),
    ).resolves.toBeUndefined();
  });

  it('reports a pilot-table statement with neither tenant nor scope, and only that', async () => {
    const c = new FakeClient();
    ctx = { tenantId: null, scope: null };
    await q(runner(c), 'SELECT * FROM "clinical_entries" WHERE id = $1');
    await q(runner(c), 'SELECT * FROM customers');
    ctx = { tenantId: 't-1', scope: null };
    await q(runner(c), 'SELECT * FROM customer_notes');
    ctx = { tenantId: null, scope: 'platform' };
    await q(runner(c), 'SELECT * FROM customer_notes');
    expect(unscoped).toEqual(['clinical_entries']);
  });
});

describe('pilotTableIn', () => {
  it('matches a pilot table as a whole word, quoted or not', () => {
    expect(pilotTableIn('UPDATE "customer_profiles" SET x=1')).toBe(
      'customer_profiles',
    );
    expect(pilotTableIn('select 1 from clinical_entries ce')).toBe(
      'clinical_entries',
    );
    expect(pilotTableIn('SELECT * FROM clinical_entries_archive')).toBeNull();
    expect(pilotTableIn('SELECT * FROM my_customer_notes')).toBeNull();
    expect(pilotTableIn('SELECT * FROM customers')).toBeNull();
  });

  it('covers every pilot table', () => {
    for (const t of RLS_PILOT_TABLES) {
      expect(pilotTableIn(`SELECT 1 FROM ${t}`)).toBe(t);
    }
  });
});

describe('rlsKey / rlsContextEnabled', () => {
  it('keys tenant and scope', () => {
    expect(rlsKey({ tenantId: 'a', scope: null })).toBe('a|');
    expect(rlsKey({ tenantId: null, scope: 'public' })).toBe('|public');
  });
  it('is on only for "on"', () => {
    expect(rlsContextEnabled('on')).toBe(true);
    expect(rlsContextEnabled(' ON ')).toBe(true);
    expect(rlsContextEnabled('off')).toBe(false);
    expect(rlsContextEnabled(undefined)).toBe(false);
    expect(rlsContextEnabled('true')).toBe(false);
  });
});

describe('installRlsContext', () => {
  it('adds the hook once', () => {
    const ds = { subscribers: [] as unknown[] };
    expect(installRlsContext(ds as never)).toBe(true);
    expect(installRlsContext(ds as never)).toBe(false);
    expect(ds.subscribers).toHaveLength(1);
  });
});

describe('getRlsContext / withRlsScope', () => {
  const ctx = new TenantContextService();
  const user = (tenantId: string | null, roles: string[] = []) => ({
    id: 'u',
    tenantId,
    email: null,
    roles,
    permissions: [],
  });

  it('is empty outside any context', () => {
    expect(getRlsContext()).toEqual({ tenantId: null, scope: null });
  });

  it('carries the authenticated tenant', () => {
    ctx.run(() => {
      ctx.setPrincipal(user('t-1'));
      expect(getRlsContext()).toEqual({ tenantId: 't-1', scope: null });
    });
  });

  it('a super admin without a tenant is the platform scope; with a tenant it is not', () => {
    ctx.run(() => {
      ctx.setPrincipal(user(null, [ROLE.SUPER_ADMIN]));
      expect(getRlsContext()).toEqual({ tenantId: null, scope: 'platform' });
      ctx.setPrincipal(user(null, ['clinic_admin']));
      expect(getRlsContext()).toEqual({ tenantId: null, scope: null });
    });
  });

  it('withRlsScope opens a context for a sweep and leaves no trace afterwards', async () => {
    const seen = await withRlsScope('platform', async () => getRlsContext());
    expect(seen).toEqual({ tenantId: null, scope: 'platform' });
    expect(getRlsContext()).toEqual({ tenantId: null, scope: null });
  });

  it('inside a request it adds the scope, keeps the tenant, and restores it', () => {
    ctx.run(() => {
      ctx.setPrincipal(user('t-1'));
      const inner = withRlsScope('public', () => getRlsContext());
      expect(inner).toEqual({ tenantId: 't-1', scope: 'public' });
      expect(getRlsContext()).toEqual({ tenantId: 't-1', scope: null });
    });
  });
});
