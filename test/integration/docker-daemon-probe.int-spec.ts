import { probeDockerDaemon } from '../utils/docker-daemon';

describe('probeDockerDaemon (infrastructure-free)', () => {
  it('succeeds on the first healthy answer without retrying', () => {
    const run = jest.fn();
    expect(probeDockerDaemon(run, 3, 10)).toEqual({
      available: true,
      reason: '',
    });
    expect(run).toHaveBeenCalledTimes(1);
  });

  it('survives a transient stall (regression: one timed-out `docker info` failed CI run #206)', () => {
    const run = jest
      .fn()
      .mockImplementationOnce(() => {
        throw Object.assign(new Error('timed out'), { code: 'ETIMEDOUT' });
      })
      .mockImplementationOnce(() => undefined);
    expect(probeDockerDaemon(run, 3, 10).available).toBe(true);
    expect(run).toHaveBeenCalledTimes(2);
  });

  it('still reports a genuinely missing daemon, with the cause of every attempt', () => {
    const run = jest.fn(() => {
      throw Object.assign(new Error('x'), { code: 'ENOENT' });
    });
    const probe = probeDockerDaemon(run, 2, 10);
    expect(probe.available).toBe(false);
    expect(probe.reason).toContain('attempt 1: ENOENT');
    expect(probe.reason).toContain('attempt 2: ENOENT');
    expect(run).toHaveBeenCalledTimes(2);
  });
});
