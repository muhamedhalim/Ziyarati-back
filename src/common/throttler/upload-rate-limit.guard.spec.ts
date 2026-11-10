import { ErrorCode } from '../errors/error-code';
import { UploadRateLimitGuard } from './upload-rate-limit.guard';

/** Fake Redis that counts per key, like the Lua INCR it stands in for. */
function build(cfg: Record<string, string | undefined>, redisFails = false) {
  const counts = new Map<string, number>();
  const client = {
    defineCommand: jest.fn(),
    uploadWindowIncr: jest.fn(async (key: string) => {
      if (redisFails) throw new Error('redis down');
      counts.set(key, (counts.get(key) ?? 0) + 1);
      return counts.get(key)!;
    }),
  };
  const guard = new UploadRateLimitGuard(
    { rateLimiter: client } as never,
    { get: (k: string) => cfg[k] } as never,
  );
  const ctx = (user?: { id?: string; tenantId?: string | null }) =>
    ({ switchToHttp: () => ({ getRequest: () => ({ user }) }) }) as never;
  return { guard, ctx, client, counts };
}

describe('UploadRateLimitGuard (T-201 / F-18)', () => {
  it('admits up to the per-user limit, then refuses with RATE_LIMITED', async () => {
    const { guard, ctx } = build({
      NODE_ENV: 'production',
      UPLOAD_RATE_LIMIT_PER_USER: '3',
      UPLOAD_RATE_LIMIT_PER_TENANT: '0',
    });
    const u = ctx({ id: 'u1', tenantId: 't1' });
    for (let i = 0; i < 3; i += 1)
      await expect(guard.canActivate(u)).resolves.toBe(true);
    await expect(guard.canActivate(u)).rejects.toMatchObject({
      code: ErrorCode.RATE_LIMITED,
    });
  });

  it('keeps users independent: one busy user does not block a colleague in the same clinic', async () => {
    const { guard, ctx } = build({
      NODE_ENV: 'production',
      UPLOAD_RATE_LIMIT_PER_USER: '1',
      UPLOAD_RATE_LIMIT_PER_TENANT: '0',
    });
    await guard.canActivate(ctx({ id: 'u1', tenantId: 't1' }));
    await expect(
      guard.canActivate(ctx({ id: 'u1', tenantId: 't1' })),
    ).rejects.toBeDefined();
    await expect(
      guard.canActivate(ctx({ id: 'u2', tenantId: 't1' })),
    ).resolves.toBe(true);
  });

  it('enforces the clinic-wide ceiling across users', async () => {
    const { guard, ctx } = build({
      NODE_ENV: 'production',
      UPLOAD_RATE_LIMIT_PER_USER: '100',
      UPLOAD_RATE_LIMIT_PER_TENANT: '2',
    });
    await guard.canActivate(ctx({ id: 'u1', tenantId: 't1' }));
    await guard.canActivate(ctx({ id: 'u2', tenantId: 't1' }));
    await expect(
      guard.canActivate(ctx({ id: 'u3', tenantId: 't1' })),
    ).rejects.toMatchObject({ code: ErrorCode.RATE_LIMITED });
    await expect(
      guard.canActivate(ctx({ id: 'u4', tenantId: 't2' })),
    ).resolves.toBe(true);
  });

  it('uses sensible defaults in production, and is off under test unless configured', async () => {
    const prod = build({ NODE_ENV: 'production' });
    const u = prod.ctx({ id: 'u1', tenantId: 't1' });
    for (let i = 0; i < 30; i += 1) await prod.guard.canActivate(u);
    await expect(prod.guard.canActivate(u)).rejects.toBeDefined(); // default 30/min

    const test = build({ NODE_ENV: 'test' });
    for (let i = 0; i < 100; i += 1)
      await test.guard.canActivate(test.ctx({ id: 'u1' }));
    expect(test.client.uploadWindowIncr).not.toHaveBeenCalled();
  });

  it('a limit of 0 disables that layer', async () => {
    const { guard, ctx, client } = build({
      NODE_ENV: 'production',
      UPLOAD_RATE_LIMIT_PER_USER: '0',
      UPLOAD_RATE_LIMIT_PER_TENANT: '0',
    });
    for (let i = 0; i < 50; i += 1)
      await guard.canActivate(ctx({ id: 'u1', tenantId: 't1' }));
    expect(client.uploadWindowIncr).not.toHaveBeenCalled();
  });

  it('falls back to a local counter at half the limit when Redis is down (fail-safe, not fail-open)', async () => {
    const { guard, ctx } = build(
      {
        NODE_ENV: 'production',
        UPLOAD_RATE_LIMIT_PER_USER: '4',
        UPLOAD_RATE_LIMIT_PER_TENANT: '0',
      },
      true,
    );
    const u = ctx({ id: 'fallback-user', tenantId: 't9' });
    await expect(guard.canActivate(u)).resolves.toBe(true);
    await expect(guard.canActivate(u)).resolves.toBe(true);
    await expect(guard.canActivate(u)).rejects.toMatchObject({
      code: ErrorCode.RATE_LIMITED,
    });
  });

  it('lets an unauthenticated request through untouched (authentication is enforced elsewhere)', async () => {
    const { guard, ctx } = build({ NODE_ENV: 'production' });
    await expect(guard.canActivate(ctx(undefined))).resolves.toBe(true);
  });
});
