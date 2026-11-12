import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

/**
 * Regression for CI run #207: `e2e-shard (3)` died on the implicit pull inside `docker run redis:7-alpine`
 * (Docker Hub token request "context deadline exceeded"). The pull is now a bounded retry in
 * scripts/ci/pull-image.sh that still fails when the image never arrives.
 */
describe('scripts/ci/pull-image.sh', () => {
  const SCRIPT = resolve(__dirname, '../../scripts/ci/pull-image.sh');
  const WORKFLOWS = resolve(__dirname, '../../.github/workflows');
  let dir: string;
  let shim: string;
  const counter = () => join(dir, 'count');

  const run = (okOnAttempt: number, attempts: number) =>
    spawnSync('bash', [SCRIPT, 'redis:7-alpine', String(attempts), '0'], {
      env: {
        ...process.env,
        DOCKER_BIN: `bash ${shim}`,
        OK_ON: String(okOnAttempt),
        COUNT_FILE: counter(),
      },
      encoding: 'utf8',
    });
  const calls = () => Number(readFileSync(counter(), 'utf8').trim() || 0);

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'pull-image-'));
    shim = join(dir, 'docker-shim.sh');
    writeFileSync(
      shim,
      [
        '#!/usr/bin/env bash',
        'n=$(( $(cat "$COUNT_FILE" 2>/dev/null || echo 0) + 1 ))',
        'echo "$n" > "$COUNT_FILE"',
        '[ "$1" = "pull" ] && [ "$n" -ge "$OK_ON" ]',
      ].join('\n'),
    );
    chmodSync(shim, 0o755);
  });

  it('succeeds at once when the first pull works', () => {
    expect(run(1, 4).status).toBe(0);
    expect(calls()).toBe(1);
  });

  it('retries a transient registry failure and then succeeds', () => {
    expect(run(3, 4).status).toBe(0);
    expect(calls()).toBe(3);
  });

  it('still fails (non-zero) when the image never arrives, after exactly the bounded attempts', () => {
    const r = run(99, 3);
    expect(r.status).toBe(1);
    expect(calls()).toBe(3);
    expect(r.stdout + r.stderr).toContain(
      'could not pull redis:7-alpine after 3 attempts',
    );
  });

  it('every Start Redis step pulls through the script before docker run', () => {
    const steps = readdirSync(WORKFLOWS)
      .filter((f) => /\.ya?ml$/.test(f))
      .flatMap((f) => {
        const text = readFileSync(join(WORKFLOWS, f), 'utf8').replace(
          /\r\n/g,
          '\n',
        );
        return [
          ...text.matchAll(
            /- name: Start Redis[^\n]*\n\s+run: \|\n((?:\s{10,}[^\n]*\n?)+)/g,
          ),
        ].map((m) => m[1]);
      });
    expect(steps.length).toBeGreaterThanOrEqual(5);
    for (const body of steps) {
      const pull = body.indexOf('bash scripts/ci/pull-image.sh redis:7-alpine');
      expect(pull).toBeGreaterThanOrEqual(0);
      expect(pull).toBeLessThan(body.indexOf('docker run'));
    }
  });
});
