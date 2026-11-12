/**
 * Shared, bounded Docker-daemon probe for the Testcontainers specs.
 *
 * Why it exists: the specs used a single `docker info` with a 5 s timeout and threw the result
 * away. On a loaded CI runner (Jest compiling 27 suites in parallel) one slow `docker info`
 * was reported as "Docker daemon is unreachable" although the daemon was up (run #206), and
 * nothing in the log said why. This probe retries, allows a realistic timeout and keeps the
 * reason, so a transient stall does not fail the gate but a genuinely missing daemon still does,
 * with its cause in the message.
 */
import { execFileSync } from 'node:child_process';

export type DockerProbe = { available: boolean; reason: string };
export type DockerInfoRunner = (timeoutMs: number) => void;

const defaultRunner: DockerInfoRunner = (timeout) => {
  execFileSync('docker', ['info', '--format', '{{.ServerVersion}}'], {
    stdio: ['ignore', 'ignore', 'pipe'],
    timeout,
  });
};

export function probeDockerDaemon(
  run: DockerInfoRunner = defaultRunner,
  attempts = 3,
  timeoutMs = 20_000,
): DockerProbe {
  const failures: string[] = [];
  for (let i = 1; i <= attempts; i++) {
    try {
      run(timeoutMs);
      return { available: true, reason: '' };
    } catch (e) {
      const err = e as NodeJS.ErrnoException & { stderr?: Buffer | string };
      const stderr = err.stderr ? String(err.stderr).trim().slice(0, 200) : '';
      failures.push(
        `attempt ${i}: ${err.code ?? err.message}${stderr ? ` (${stderr})` : ''}`,
      );
    }
  }
  return { available: false, reason: failures.join('; ') };
}
