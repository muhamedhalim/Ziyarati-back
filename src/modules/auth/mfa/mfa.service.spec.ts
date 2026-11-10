import * as bcrypt from 'bcrypt';

import { MfaService } from './mfa.service';
import { currentStep, totpAt } from './totp';

/** In-memory fakes: the logic under test is replay, lockout, recovery and the challenge boundary. */
function build() {
  const rows: any[] = [];
  const recov: any[] = [];
  const mfaRepo: any = {
    findOne: jest.fn(
      async ({ where }: any) =>
        rows.find((r) => r.user_id === where.user_id) ?? null,
    ),
    create: (x: any) => ({
      id: `m${rows.length + 1}`,
      failed_attempts: 0,
      locked_until: null,
      last_used_step: null,
      enabled: false,
      ...x,
    }),
    save: jest.fn(async (x: any) => {
      rows.push(x);
      return x;
    }),
    update: jest.fn(async (w: any, v: any) => {
      Object.assign(rows.find((r) => r.id === w.id) ?? {}, v);
    }),
    delete: jest.fn(async (w: any) => {
      const i = rows.findIndex((r) => r.user_id === w.user_id);
      if (i >= 0) rows.splice(i, 1);
    }),
    // Atomic failed-attempt increment (F-38): mirrors the SQL in MfaService.verify.
    query: jest.fn(async (_sql: string, [id, max]: [string, number]) => {
      const r = rows.find((x) => x.id === id);
      if (!r) return [];
      const next = r.failed_attempts + 1;
      if (next >= max) {
        r.failed_attempts = 0;
        r.locked_until = new Date(Date.now() + 15 * 60_000);
      } else r.failed_attempts = next;
      return [
        { locked: !!r.locked_until && r.locked_until.getTime() > Date.now() },
      ];
    }),
    createQueryBuilder: () => {
      let set: any;
      let params: any;
      const qb: any = {
        update: () => qb,
        set: (s: any) => {
          set = s;
          return qb;
        },
        where: (_: string, p: any) => {
          params = p;
          return qb;
        },
        execute: async () => {
          const r = rows.find((x) => x.id === params.id);
          if (
            r &&
            (r.last_used_step === null ||
              Number(r.last_used_step) < params.step)
          ) {
            Object.assign(r, set);
            return { affected: 1 };
          }
          return { affected: 0 };
        },
      };
      return qb;
    },
  };
  const recovRepo: any = {
    find: jest.fn(async ({ where }: any) =>
      recov.filter((r) => r.user_id === where.user_id),
    ),
    create: (x: any) => ({ id: `r${recov.length + 1}`, used_at: null, ...x }),
    save: jest.fn(async (x: any) => {
      recov.push(x);
      return x;
    }),
    delete: jest.fn(async (w: any) => {
      for (let i = recov.length - 1; i >= 0; i--)
        if (recov[i].user_id === w.user_id) recov.splice(i, 1);
    }),
    createQueryBuilder: () => {
      let params: any;
      const qb: any = {
        update: () => qb,
        set: () => qb,
        where: (_: string, p: any) => {
          params = p;
          return qb;
        },
        execute: async () => {
          const r = recov.find((x) => x.id === params.id && !x.used_at);
          if (r) {
            r.used_at = new Date();
            return { affected: 1 };
          }
          return { affected: 0 };
        },
      };
      return qb;
    },
  };
  const audit: any = { create: (x: any) => x, save: jest.fn() };
  const crypto: any = {
    encrypt: (s: string) => `enc:${s}`,
    decrypt: (s: string) => s.replace(/^enc:/, ''),
  };
  const jwtStore = new Map<string, any>();
  const jwt: any = {
    signAsync: jest.fn(async (p: any) => {
      const t = `tok${jwtStore.size}`;
      jwtStore.set(t, p);
      return t;
    }),
    verifyAsync: jest.fn(async (t: string) => {
      if (!jwtStore.has(t)) throw new Error('bad');
      return jwtStore.get(t);
    }),
  };
  const config: any = { get: jest.fn(), getOrThrow: () => 'secret' };
  const sessions: any = { update: jest.fn(async () => undefined) };
  const svc = new MfaService(
    mfaRepo,
    recovRepo,
    audit,
    sessions,
    crypto,
    jwt,
    config,
  );
  return { svc, rows, recov, audit, config, sessions };
}

describe('MfaService', () => {
  it('enrols, rejects replay of the same code, and locks after 5 failures', async () => {
    const { svc, rows } = build();
    const { secret } = await svc.startSetup('u1', 'a@b.c');
    const step = currentStep();
    const codes = await svc.confirmSetup('u1', totpAt(secret, step));
    expect(codes).toHaveLength(10);
    expect(rows[0].enabled).toBe(true);
    // the enrolment code's step is spent: replay refused
    await expect(
      svc.verify('u1', { code: totpAt(secret, step) }),
    ).rejects.toThrow();
    // a later step is accepted
    await svc.verify('u1', { code: totpAt(secret, step + 1) });
    for (let i = 0; i < 5; i++)
      await expect(svc.verify('u1', { code: '000000' })).rejects.toThrow();
    await expect(
      svc.verify('u1', { code: totpAt(secret, step + 1) }),
    ).rejects.toThrow(/Too many/);
  });

  it('recovery codes work once and are stored hashed', async () => {
    const { svc, recov } = build();
    const { secret } = await svc.startSetup('u2', 'a@b.c');
    const codes = await svc.confirmSetup('u2', totpAt(secret, currentStep()));
    expect(recov.every((r) => r.code_hash.startsWith('$2'))).toBe(true);
    expect(JSON.stringify(recov)).not.toContain(codes[0]);
    await svc.verify('u2', { recoveryCode: codes[0] });
    await expect(
      svc.verify('u2', { recoveryCode: codes[0] }),
    ).rejects.toThrow();
  });

  it('a verify challenge cannot be used as an enrolment challenge', async () => {
    const { svc } = build();
    const t = await svc.issueChallenge('u3', 'mfa_verify');
    await expect(svc.parseChallenge(t, 'mfa_enroll')).rejects.toThrow();
    await expect(svc.parseChallenge(t, 'mfa_verify')).resolves.toBe('u3');
    await expect(svc.parseChallenge('garbage', 'mfa_verify')).rejects.toThrow();
  });

  const platformAdmin = {
    tenantId: null,
    roles: ['super_admin'],
    permissions: [],
  };
  const owner = { tenantId: 't1', roles: ['owner'], permissions: [] };
  const doctor = {
    tenantId: 't1',
    roles: ['doctor'],
    permissions: ['clinical.records.read'],
  };
  const patient = { tenantId: 't1', roles: ['customer'], permissions: [] };

  it('privileged tier is enforced from MFA_ENFORCE_FROM, clinical tier from its own date', async () => {
    const { svc, config } = build();
    const dates: Record<string, string> = {};
    config.get.mockImplementation((k: string) => dates[k]);
    expect(await svc.enrolmentRequired('p1', platformAdmin)).toBe(false); // unset
    dates.MFA_ENFORCE_FROM = '2000-01-01';
    expect(await svc.enrolmentRequired('p1', platformAdmin)).toBe(true);
    expect(await svc.enrolmentRequired('o1', owner)).toBe(true);
    expect(await svc.enrolmentRequired('d1', doctor)).toBe(false); // clinical date not set
    dates.MFA_ENFORCE_CLINICAL_FROM = '2000-01-01';
    expect(await svc.enrolmentRequired('d1', doctor)).toBe(true);
    expect(await svc.enrolmentRequired('x1', patient)).toBe(false); // patients never forced
    dates.MFA_ENFORCE_FROM = '2999-01-01';
    expect(await svc.enrolmentRequired('p1', platformAdmin)).toBe(false); // future date
    dates.MFA_ENFORCE_FROM = 'not-a-date';
    expect(await svc.enrolmentRequired('p1', platformAdmin)).toBe(false); // typo cannot lock out
  });

  it('an enrolled mandatory user is no longer "enrolment required"', async () => {
    const { svc, config } = build();
    config.get.mockImplementation((k: string) =>
      k === 'MFA_ENFORCE_FROM' ? '2000-01-01' : undefined,
    );
    const { secret } = await svc.startSetup('p1', 'a@b.c');
    await svc.confirmSetup('p1', totpAt(secret, currentStep()));
    expect(await svc.enrolmentRequired('p1', platformAdmin)).toBe(false);
  });

  it('enrolment, admin reset and disable all end every session of the user', async () => {
    const { svc, sessions } = build();
    const { secret } = await svc.startSetup('u9', 'a@b.c');
    await svc.confirmSetup('u9', totpAt(secret, currentStep()));
    expect(sessions.update).toHaveBeenCalledTimes(1);
    await svc.adminReset('u9', 'actor');
    expect(sessions.update).toHaveBeenCalledTimes(2);
    const s2 = await svc.startSetup('u10', 'a@b.c');
    await svc.confirmSetup('u10', totpAt(s2.secret, currentStep()));
    await svc.disable('u10', totpAt(s2.secret, currentStep() + 1));
    expect(sessions.update).toHaveBeenCalledTimes(4);
  });

  it('admin cannot reset their own factor; a reset is audited', async () => {
    const { svc, audit } = build();
    await expect(svc.adminReset('a', 'a')).rejects.toThrow();
    await svc.adminReset('t', 'actor');
    expect(audit.save).toHaveBeenCalled();
  });

  it('enrol, recovery-code use, lock and disable each leave an audit row without secrets', async () => {
    const { svc, audit } = build();
    const actions = () => audit.save.mock.calls.map((c: any[]) => c[0].action);

    const { secret } = await svc.startSetup('u9', 'a@b.c');
    const step = currentStep();
    const codes = await svc.confirmSetup('u9', totpAt(secret, step));
    expect(actions()).toContain('auth.mfa.enrolled');

    await svc.verify('u9', { recoveryCode: codes[0] });
    expect(actions()).toContain('auth.mfa.recovery_code_used');

    for (let i = 0; i < 5; i++)
      await expect(svc.verify('u9', { code: '000000' })).rejects.toThrow();
    expect(actions()).toContain('auth.mfa.locked');

    // unlock path: a fresh service state is simplest for disable
    const b = build();
    const s2 = await b.svc.startSetup('u8', 'a@b.c');
    const st = currentStep();
    await b.svc.confirmSetup('u8', totpAt(s2.secret, st));
    await b.svc.disable('u8', totpAt(s2.secret, st + 1));
    expect(b.audit.save.mock.calls.map((c: any[]) => c[0].action)).toContain(
      'auth.mfa.disabled',
    );

    const serialised = JSON.stringify(audit.save.mock.calls);
    expect(serialised).not.toContain(secret);
    expect(serialised).not.toContain(codes[0]);
  });

  it('an audit write failure never blocks the security decision', async () => {
    const { svc, audit } = build();
    audit.save.mockRejectedValue(new Error('db down'));
    const { secret } = await svc.startSetup('u7', 'a@b.c');
    await expect(
      svc.confirmSetup('u7', totpAt(secret, currentStep())),
    ).resolves.toHaveLength(10);
  });

  it('unused import guard', () => {
    expect(bcrypt).toBeDefined();
  });
});
