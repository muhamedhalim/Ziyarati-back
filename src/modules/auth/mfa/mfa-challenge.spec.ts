import { JwtService } from '@nestjs/jwt';

import { MfaService } from './mfa.service';

/**
 * F-38: challenges are single-use, expire, and burn after 5 failed attempts. The challenge
 * repository is an in-memory fake that mirrors the SQL semantics of the real table.
 */
function build() {
  const store = new Map<string, any>();
  const challenges: any = {
    insert: jest.fn(async (r: any) => {
      store.set(r.jti, { failed_attempts: 0, consumed_at: null, ...r });
    }),
    findOne: jest.fn(async ({ where }: any) => store.get(where.jti) ?? null),
    query: jest.fn(async (_sql: string, [jti, max]: [string, number]) => {
      const r = store.get(jti);
      if (!r) return;
      r.failed_attempts += 1;
      if (r.failed_attempts >= max && !r.consumed_at)
        r.consumed_at = new Date();
    }),
    createQueryBuilder: () => {
      let p: any;
      const qb: any = {
        update: () => qb,
        set: () => qb,
        where: (_: string, params: any) => {
          p = params;
          return qb;
        },
        execute: async () => {
          const r = store.get(p.jti);
          if (
            r &&
            !r.consumed_at &&
            r.expires_at.getTime() > Date.now() &&
            r.failed_attempts < p.max
          ) {
            r.consumed_at = new Date();
            return { affected: 1 };
          }
          return { affected: 0 };
        },
      };
      return qb;
    },
  };
  const svc = new MfaService(
    {} as any,
    {} as any,
    {} as any,
    {} as any,
    {} as any,
    new JwtService(),
    {
      getOrThrow: () => 'a-very-long-test-secret-value-0123456789',
      get: () => undefined,
    } as any,
    challenges,
  );
  return { svc, store };
}

describe('MFA challenges (F-38)', () => {
  it('opens a fresh challenge, then refuses a replay once it is consumed', async () => {
    const { svc } = build();
    const token = await svc.issueChallenge('u1', 'mfa_verify');
    const { userId, jti } = await svc.openChallenge(token, 'mfa_verify');
    expect(userId).toBe('u1');
    await svc.consumeChallenge(jti);
    await expect(svc.openChallenge(token, 'mfa_verify')).rejects.toThrow();
    await expect(svc.consumeChallenge(jti)).rejects.toThrow();
  });

  it('lets exactly one of two concurrent consumers win', async () => {
    const { svc } = build();
    const { jti } = await svc.openChallenge(
      await svc.issueChallenge('u1', 'mfa_verify'),
      'mfa_verify',
    );
    const results = await Promise.allSettled([
      svc.consumeChallenge(jti),
      svc.consumeChallenge(jti),
    ]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
  });

  it('refuses a challenge of the wrong purpose and an expired one', async () => {
    const { svc, store } = build();
    const token = await svc.issueChallenge('u1', 'mfa_enroll');
    await expect(svc.openChallenge(token, 'mfa_verify')).rejects.toThrow();
    const t2 = await svc.issueChallenge('u1', 'mfa_verify');
    for (const r of store.values()) r.expires_at = new Date(Date.now() - 1000);
    await expect(svc.openChallenge(t2, 'mfa_verify')).rejects.toThrow();
  });

  it('burns the challenge after 5 failed attempts', async () => {
    const { svc } = build();
    const token = await svc.issueChallenge('u1', 'mfa_verify');
    const { jti } = await svc.openChallenge(token, 'mfa_verify');
    for (let i = 0; i < 5; i += 1) await (svc as any).failChallenge(jti);
    await expect(svc.openChallenge(token, 'mfa_verify')).rejects.toThrow();
  });

  it('refuses a token that carries no challenge id (pre-F-38 tokens)', async () => {
    const { svc } = build();
    const jwt = new JwtService();
    const legacy = await jwt.signAsync(
      { sub: 'u1', type: 'mfa_verify' },
      {
        secret: 'a-very-long-test-secret-value-0123456789:mfa-challenge',
        expiresIn: 300,
      },
    );
    await expect(svc.openChallenge(legacy, 'mfa_verify')).rejects.toThrow();
  });
});
