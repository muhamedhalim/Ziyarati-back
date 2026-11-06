import { PrincipalCacheService, type CachedPrincipal } from './principal-cache.service';

describe('PrincipalCacheService (P1-3)', () => {
  const principal = (id = 'u1'): CachedPrincipal => ({
    principal: {
      id,
      tenantId: 't1',
      email: 'a@b.c',
      fullName: 'A',
      roles: ['doctor'],
      permissions: ['p.read'],
    },
    tenant: { id: 't1', is_active: true } as never,
  });

  const build = (env: Record<string, string> = {}) => {
    const dataSource = { subscribers: [] as unknown[] };
    const svc = new PrincipalCacheService(
      { get: (k: string) => env[k] } as never,
      dataSource as never,
    );
    return { svc, dataSource };
  };

  const qr = (active: boolean) => ({ isTransactionActive: active }) as never;
  const meta = (tableName: string) => ({ tableName }) as never;

  it('loads once and serves the next calls from memory', async () => {
    const { svc } = build();
    const load = jest.fn().mockResolvedValue(principal());
    await svc.getOrLoad('u1', load);
    await svc.getOrLoad('u1', load);
    await svc.getOrLoad('u1', load);
    expect(load).toHaveBeenCalledTimes(1);
  });

  it('registers itself as a TypeORM subscriber', () => {
    const { svc, dataSource } = build();
    expect(dataSource.subscribers).toContain(svc);
  });

  it('hands every caller its own copy (a guard mutating it cannot poison the cache)', async () => {
    const { svc } = build();
    const load = jest.fn().mockResolvedValue(principal());
    const a = await svc.getOrLoad('u1', load);
    const b = await svc.getOrLoad('u1', load);
    b.principal.permissions.push('admin.everything');
    const c = await svc.getOrLoad('u1', load);
    expect(c.principal.permissions).toEqual(['p.read']);
    expect(a).not.toBe(b);
  });

  it('never caches a failed load (an inactive user is re-checked every request)', async () => {
    const { svc } = build();
    const load = jest
      .fn()
      .mockRejectedValueOnce(new Error('USER_INACTIVE'))
      .mockResolvedValueOnce(principal());
    await expect(svc.getOrLoad('u1', load)).rejects.toThrow('USER_INACTIVE');
    await svc.getOrLoad('u1', load);
    expect(load).toHaveBeenCalledTimes(2);
  });

  it('expires after the TTL', async () => {
    jest.useFakeTimers();
    try {
      const { svc } = build({ PRINCIPAL_CACHE_TTL_MS: '1000' });
      const load = jest.fn().mockResolvedValue(principal());
      await svc.getOrLoad('u1', load);
      jest.advanceTimersByTime(1001);
      await svc.getOrLoad('u1', load);
      expect(load).toHaveBeenCalledTimes(2);
    } finally {
      jest.useRealTimers();
    }
  });

  it('is fully off with a TTL <= 0 and registers no subscriber', async () => {
    const { svc, dataSource } = build({ PRINCIPAL_CACHE_TTL_MS: '0' });
    const load = jest.fn().mockResolvedValue(principal());
    await svc.getOrLoad('u1', load);
    await svc.getOrLoad('u1', load);
    expect(load).toHaveBeenCalledTimes(2);
    expect(dataSource.subscribers).toHaveLength(0);
  });

  describe('invalidation on committed writes', () => {
    it('a users-row update drops only that user, immediately when no transaction is open', async () => {
      const { svc } = build();
      const load = jest.fn().mockImplementation(async (/* unused */) => principal());
      await svc.getOrLoad('u1', load);
      await svc.getOrLoad('u2', load);
      svc.afterUpdate({ metadata: meta('users'), entity: { id: 'u1' }, queryRunner: qr(false) } as never);
      await svc.getOrLoad('u1', load); // reload
      await svc.getOrLoad('u2', load); // still cached
      expect(load).toHaveBeenCalledTimes(3);
    });

    it.each(['user_roles', 'role_permissions', 'roles', 'permissions', 'tenants'])(
      'a %s change drops every entry',
      async (table) => {
        const { svc } = build();
        const load = jest.fn().mockResolvedValue(principal());
        await svc.getOrLoad('u1', load);
        await svc.getOrLoad('u2', load);
        svc.afterInsert({ metadata: meta(table), entity: {}, queryRunner: qr(false) } as never);
        await svc.getOrLoad('u1', load);
        await svc.getOrLoad('u2', load);
        expect(load).toHaveBeenCalledTimes(4);
      },
    );

    it('a query-builder update with no entity id drops everything', async () => {
      const { svc } = build();
      const load = jest.fn().mockResolvedValue(principal());
      await svc.getOrLoad('u1', load);
      svc.afterUpdate({ metadata: meta('users'), entity: undefined, queryRunner: qr(false) } as never);
      await svc.getOrLoad('u1', load);
      expect(load).toHaveBeenCalledTimes(2);
    });

    it('ignores tables the principal is not built from', async () => {
      const { svc } = build();
      const load = jest.fn().mockResolvedValue(principal());
      await svc.getOrLoad('u1', load);
      svc.afterUpdate({ metadata: meta('appointments'), entity: { id: 'x' }, queryRunner: qr(false) } as never);
      svc.afterInsert({ metadata: meta('refresh_tokens'), entity: {}, queryRunner: qr(false) } as never);
      await svc.getOrLoad('u1', load);
      expect(load).toHaveBeenCalledTimes(1);
    });

    it('inside a transaction the entry stays until COMMIT, then is dropped; rollback keeps it', async () => {
      const { svc } = build();
      const load = jest.fn().mockResolvedValue(principal());
      const runner = { isTransactionActive: true };
      await svc.getOrLoad('u1', load);

      svc.afterUpdate({ metadata: meta('users'), entity: { id: 'u1' }, queryRunner: runner } as never);
      await svc.getOrLoad('u1', load);
      expect(load).toHaveBeenCalledTimes(1); // nothing dropped before commit

      runner.isTransactionActive = false; // outermost ROLLBACK
      svc.afterTransactionRollback({ queryRunner: runner } as never);
      svc.afterTransactionCommit({ queryRunner: runner } as never); // nothing pending any more
      await svc.getOrLoad('u1', load);
      expect(load).toHaveBeenCalledTimes(1);

      runner.isTransactionActive = true;
      svc.afterUpdate({ metadata: meta('users'), entity: { id: 'u1' }, queryRunner: runner } as never);
      runner.isTransactionActive = false; // outermost COMMIT
      svc.afterTransactionCommit({ queryRunner: runner } as never);
      await svc.getOrLoad('u1', load);
      expect(load).toHaveBeenCalledTimes(2);
    });

    it('a released SAVEPOINT (nested commit event) does not apply invalidations early', async () => {
      const { svc } = build();
      const load = jest.fn().mockResolvedValue(principal());
      const runner = { isTransactionActive: true };
      await svc.getOrLoad('u1', load);
      svc.afterUpdate({ metadata: meta('users'), entity: { id: 'u1' }, queryRunner: runner } as never);
      svc.afterTransactionCommit({ queryRunner: runner } as never); // inner release: still active
      await svc.getOrLoad('u1', load);
      expect(load).toHaveBeenCalledTimes(1);
      svc.afterTransactionRollback({ queryRunner: runner } as never); // inner rollback keeps pending
      runner.isTransactionActive = false;
      svc.afterTransactionCommit({ queryRunner: runner } as never); // real COMMIT
      await svc.getOrLoad('u1', load);
      expect(load).toHaveBeenCalledTimes(2);
    });

    it('a load that raced an invalidation is not stored (no stale entry survives the commit)', async () => {
      const { svc } = build();
      let release!: (v: CachedPrincipal) => void;
      const slow = new Promise<CachedPrincipal>((r) => (release = r));
      const inflight = svc.getOrLoad('u1', () => slow);
      // A role change commits while the old-state load is still running.
      svc.afterUpdate({ metadata: meta('user_roles'), entity: {}, queryRunner: qr(false) } as never);
      release(principal());
      await inflight;
      const load = jest.fn().mockResolvedValue(principal());
      await svc.getOrLoad('u1', load);
      expect(load).toHaveBeenCalledTimes(1); // had to load again: the raced result was not cached
    });
  });
});
