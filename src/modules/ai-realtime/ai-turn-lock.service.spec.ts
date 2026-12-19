import { AiTurnLockService } from './ai-turn-lock.service';
import { AppRedisService } from '../../queue/app-redis.service';

/** A tiny in-memory stand-in for the Redis commands the lock uses. */
function fakeRedis() {
  const store = new Map<string, string>();
  const ttl = new Map<string, number>();
  return {
    store,
    ttl,
    set: jest.fn(
      async (key: string, value: string, _px: 'PX', ms: number, _nx: 'NX') => {
        if (store.has(key)) return null;
        store.set(key, value);
        ttl.set(key, ms);
        return 'OK';
      },
    ),
    eval: jest.fn(
      async (_script: string, _n: number, key: string, token: string) => {
        if (store.get(key) !== token) return 0;
        store.delete(key);
        return 1;
      },
    ),
  };
}

function service(
  redis: ReturnType<typeof fakeRedis> | { set: jest.Mock; eval: jest.Mock },
) {
  return new AiTurnLockService({
    rateLimiter: redis,
  } as unknown as AppRedisService);
}

describe('AiTurnLockService', () => {
  afterEach(() => {
    delete process.env.AI_TURN_LOCK_TTL_MS;
  });

  it('admits one turn per conversation until it is released', async () => {
    const redis = fakeRedis();
    const locks = service(redis);

    const first = await locks.acquire('t1:conversation:c1');
    expect(first).not.toBeNull();
    expect(await locks.acquire('t1:conversation:c1')).toBeNull();
    // Another conversation is unaffected.
    expect(await locks.acquire('t1:conversation:c2')).not.toBeNull();

    await locks.release(first);
    expect(await locks.acquire('t1:conversation:c1')).not.toBeNull();
  });

  it('a turn that outlived its lock cannot free the lock a later turn now holds', async () => {
    const redis = fakeRedis();
    const locks = service(redis);
    const stale = await locks.acquire('t1:conversation:c1');
    // The TTL expired and a later turn took the conversation.
    redis.store.clear();
    const current = await locks.acquire('t1:conversation:c1');

    await locks.release(stale);
    expect(await locks.acquire('t1:conversation:c1')).toBeNull();
    await locks.release(current);
    expect(await locks.acquire('t1:conversation:c1')).not.toBeNull();
  });

  it('expires on its own, with the configured TTL (default 3 minutes)', async () => {
    const redis = fakeRedis();
    await service(redis).acquire('a');
    expect([...redis.ttl.values()]).toEqual([180_000]);
    process.env.AI_TURN_LOCK_TTL_MS = '45000';
    await service(redis).acquire('b');
    expect([...redis.ttl.values()]).toEqual([180_000, 45_000]);
  });

  it('hashes the scope: no tenant or conversation id appears in the key', async () => {
    const redis = fakeRedis();
    await service(redis).acquire('tenant-123:conversation:conv-456');
    const [key] = [...redis.store.keys()];
    expect(key).not.toContain('tenant-123');
    expect(key).not.toContain('conv-456');
    expect(key).toMatch(/ai:turn-lock:[0-9a-f]{40}$/);
  });

  it('fails open when Redis is down: the turn runs, and release is a no-op', async () => {
    const redis = {
      set: jest.fn().mockRejectedValue(new Error('ECONNREFUSED')),
      eval: jest.fn(),
    };
    const locks = service(redis);
    const lock = await locks.acquire('t1:conversation:c1');
    expect(lock).not.toBeNull();
    await expect(locks.release(lock)).resolves.toBeUndefined();
    expect(redis.eval).not.toHaveBeenCalled();
  });

  it('release never throws', async () => {
    const redis = fakeRedis();
    redis.eval.mockRejectedValue(new Error('down'));
    const locks = service(redis);
    const lock = await locks.acquire('x');
    await expect(locks.release(lock)).resolves.toBeUndefined();
    await expect(locks.release(null)).resolves.toBeUndefined();
  });
});
