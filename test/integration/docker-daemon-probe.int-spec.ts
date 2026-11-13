import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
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

  it('no spec carries its own single-shot `docker info` probe (run #211: upload-storage e2e kept the 5 s one)', () => {
    const roots = [join(__dirname, '..'), __dirname];
    const offenders: string[] = [];
    for (const dir of new Set(roots)) {
      for (const f of readdirSync(dir)) {
        if (!/\.(e2e-spec|int-spec)\.ts$/.test(f)) continue;
        if (f === 'docker-daemon-probe.int-spec.ts') continue;
        if (
          /\bdocker['"]\s*,\s*\[\s*['"]info['"]/.test(
            readFileSync(join(dir, f), 'utf8'),
          )
        )
          offenders.push(f);
      }
    }
    expect(offenders).toEqual([]);
  });
});
