import { JwtService } from '@nestjs/jwt';

/**
 * Audit F-24: tokens must verify under HS256 only. The module registrations pass
 * `verifyOptions.algorithms = ['HS256']`; this pins the behaviour of that option set.
 */
describe('JWT algorithm pin', () => {
  const secret = 'x'.repeat(48);
  const pinned = new JwtService({
    signOptions: { algorithm: 'HS256' },
    verifyOptions: { algorithms: ['HS256'] },
  });

  it('accepts an HS256 token', async () => {
    const t = await pinned.signAsync({ sub: 'u1' }, { secret });
    await expect(pinned.verifyAsync(t, { secret })).resolves.toMatchObject({
      sub: 'u1',
    });
  });

  it('rejects an HS512 token signed with the same secret', async () => {
    const t = await new JwtService().signAsync(
      { sub: 'u1' },
      { secret, algorithm: 'HS512' },
    );
    await expect(pinned.verifyAsync(t, { secret })).rejects.toThrow();
  });

  it('rejects an unsigned (alg=none) token', async () => {
    const b64 = (o: object) =>
      Buffer.from(JSON.stringify(o)).toString('base64url');
    const t = `${b64({ alg: 'none', typ: 'JWT' })}.${b64({ sub: 'u1' })}.`;
    await expect(pinned.verifyAsync(t, { secret })).rejects.toThrow();
  });
});
