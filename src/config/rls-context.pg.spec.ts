import { DataSource } from 'typeorm';

import {
  TenantContextService,
  withRlsScope,
} from '../core/tenant-context/tenant-context.service';
import { installRlsContext } from './rls-context';

/**
 * RLS phase 0 hook against a REAL Postgres: the settings each statement sees
 * on one pooled connection, across tenants, transactions, an isolation level,
 * a rolled-back savepoint and raw transaction control.
 *
 * Opt-in: runs only when `ZT_RLS_PG_URL` names a DISPOSABLE database. It
 * creates nothing; any empty database works.
 */
const URL = process.env.ZT_RLS_PG_URL;
const suite = URL ? describe : describe.skip;

suite('RLS context hook on Postgres', () => {
  let ds: DataSource;
  const ctx = new TenantContextService();
  const unscoped: string[] = [];

  const asTenant = <T>(tenantId: string | null, fn: () => Promise<T>) =>
    ctx.run(() => {
      if (tenantId) {
        ctx.setPrincipal({
          id: 'u',
          tenantId,
          email: null,
          roles: [],
          permissions: [],
        });
      }
      return fn();
    });

  const seen = async (q: { query: DataSource['query'] } = ds) => {
    const [row] = await q.query(
      `SELECT current_setting('app.tenant_id', true) AS t, current_setting('app.rls_scope', true) AS s`,
    );
    return `${row.t ?? ''}|${row.s ?? ''}`;
  };

  beforeAll(async () => {
    // ONE connection, so every case below reuses the same pooled session.
    ds = await new DataSource({
      type: 'postgres',
      url: URL,
      extra: { max: 1 },
    }).initialize();
    installRlsContext(ds, { onUnscoped: (t) => unscoped.push(t) });
  });

  afterAll(async () => {
    await ds?.destroy();
  });

  it('each statement sees the tenant it runs for, on a shared connection', async () => {
    expect(await asTenant('a', () => seen())).toBe('a|');
    expect(await asTenant('b', () => seen())).toBe('b|');
    expect(await asTenant(null, () => seen())).toBe('|');
    expect(await asTenant('a', () => seen())).toBe('a|');
  });

  it('a transaction with an isolation level works and sees its tenant; nothing outlives it', async () => {
    await asTenant('b', () => seen()); // session = b
    const inside = await asTenant('c', () =>
      ds.transaction('SERIALIZABLE', async (m) => {
        const [lvl] = await m.query(`SHOW transaction_isolation`);
        return { lvl: lvl.transaction_isolation, who: await seen(m) };
      }),
    );
    expect(inside).toEqual({ lvl: 'serializable', who: 'c|' });
    // Raw read of the session, bypassing the hook's own set: still b.
    const qr = ds.createQueryRunner();
    try {
      const client = (await qr.connect()) as {
        query: (s: string) => Promise<{ rows: { t: string }[] }>;
      };
      const raw = await client.query(
        `SELECT current_setting('app.tenant_id', true) AS t`,
      );
      expect(raw.rows[0].t).toBe('b');
    } finally {
      await qr.release();
    }
  });

  it('a value set inside a rolled-back savepoint is re-set, never trusted', async () => {
    await asTenant('b', () => seen()); // session = b
    const qr = ds.createQueryRunner();
    try {
      await qr.startTransaction();
      // Outer transaction runs for x: local = x.
      expect(await asTenant('x', () => seen(qr.manager))).toBe('x|');
      await qr.startTransaction(); // SAVEPOINT
      // Inside the savepoint for b: local = b.
      expect(await asTenant('b', () => seen(qr.manager))).toBe('b|');
      await qr.rollbackTransaction(); // ROLLBACK TO SAVEPOINT: Postgres is back to x
      // A hook that trusted its memory (or fell back to the session value b)
      // would skip the set here and the statement would run as x.
      expect(await asTenant('b', () => seen(qr.manager))).toBe('b|');
      await qr.commitTransaction();
    } finally {
      await qr.release();
    }
    expect(await asTenant('b', () => seen())).toBe('b|');
  });

  it('raw BEGIN … ROLLBACK cannot leave a stale remembered value', async () => {
    const qr = ds.createQueryRunner();
    try {
      await asTenant('a', async () => {
        await qr.query('SELECT 1'); // session = a
      });
      await asTenant('e', async () => {
        await qr.query('BEGIN');
        expect(await seen(qr.manager)).toBe('e|'); // session set inside the raw tx
        await qr.query('ROLLBACK'); // Postgres reverts the session value to a
      });
      expect(await asTenant('e', () => seen(qr.manager))).toBe('e|');
    } finally {
      await qr.release();
    }
  });

  it('a cross-tenant scope reaches the statement', async () => {
    expect(await withRlsScope('platform', () => seen())).toBe('|platform');
    expect(
      await asTenant('a', () => withRlsScope('public', () => seen())),
    ).toBe('a|public');
  });

  it('counts an unscoped statement on a pilot table', async () => {
    unscoped.length = 0;
    await asTenant(null, () =>
      ds.query(`SELECT 1 FROM (SELECT 1) AS customer_notes`),
    );
    await asTenant('a', () =>
      ds.query(`SELECT 1 FROM (SELECT 1) AS customer_notes`),
    );
    expect(unscoped).toEqual(['customer_notes']);
  });
});
