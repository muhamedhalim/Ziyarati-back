import { JwtService } from '@nestjs/jwt';
import {
  hasHs256Signature,
  pickSecretForToken,
  secretWindow,
  verifyWithWindow,
} from './jwt-secret-window';

const OLD = 'o'.repeat(48);
const NEW = 'n'.repeat(48);

function cfg(values: Record<string, string | undefined>) {
  return {
    get: (k: string) => values[k],
    getOrThrow: (k: string) => {
      const v = values[k];
      if (!v) throw new Error(`missing ${k}`);
      return v;
    },
  };
}

describe('JWT secret rotation window (R1-5 / F-11)', () => {
  const jwt = new JwtService({});

  it('window is [current] without a previous value, [current, previous] with one', () => {
    expect(
      secretWindow(cfg({ JWT_ACCESS_SECRET: NEW }), 'JWT_ACCESS_SECRET'),
    ).toEqual([NEW]);
    expect(
      secretWindow(
        cfg({ JWT_ACCESS_SECRET: NEW, JWT_ACCESS_SECRET_PREVIOUS: OLD }),
        'JWT_ACCESS_SECRET',
      ),
    ).toEqual([NEW, OLD]);
    expect(
      secretWindow(
        cfg({ JWT_ACCESS_SECRET: NEW, JWT_ACCESS_SECRET_PREVIOUS: '' }),
        'JWT_ACCESS_SECRET',
      ),
    ).toEqual([NEW]);
  });

  it('still requires the current secret', () => {
    expect(() => secretWindow(cfg({}), 'JWT_REFRESH_SECRET')).toThrow(
      'missing',
    );
  });

  it('a token signed with the previous secret verifies inside the window and not after', async () => {
    const token = await jwt.signAsync(
      { sub: 'u1' },
      { secret: OLD, expiresIn: '5m' },
    );
    const verify = (s: string) => jwt.verifyAsync(token, { secret: s });
    await expect(verifyWithWindow([NEW, OLD], verify)).resolves.toMatchObject({
      sub: 'u1',
    });
    await expect(verifyWithWindow([NEW], verify)).rejects.toBeDefined();
  });

  it('a token signed with the current secret verifies; a foreign secret never does', async () => {
    const good = await jwt.signAsync({ sub: 'u1' }, { secret: NEW });
    const bad = await jwt.signAsync({ sub: 'u1' }, { secret: 'x'.repeat(48) });
    await expect(
      verifyWithWindow([NEW, OLD], (s) => jwt.verifyAsync(good, { secret: s })),
    ).resolves.toBeDefined();
    await expect(
      verifyWithWindow([NEW, OLD], (s) => jwt.verifyAsync(bad, { secret: s })),
    ).rejects.toBeDefined();
  });

  it('pickSecretForToken selects the signing secret, defaults to current, tolerates junk', async () => {
    const oldTok = await jwt.signAsync({ sub: 'u1' }, { secret: OLD });
    const newTok = await jwt.signAsync({ sub: 'u1' }, { secret: NEW });
    expect(pickSecretForToken(oldTok, [NEW, OLD])).toBe(OLD);
    expect(pickSecretForToken(newTok, [NEW, OLD])).toBe(NEW);
    expect(pickSecretForToken('not.a.jwt', [NEW, OLD])).toBe(NEW);
    expect(pickSecretForToken('', [NEW, OLD])).toBe(NEW);
    expect(hasHs256Signature(oldTok, NEW)).toBe(false);
  });
});
