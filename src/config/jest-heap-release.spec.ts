import { readFileSync } from 'fs';
import { join } from 'path';
import { PerformanceObserver } from 'perf_hooks';
import { collectDefaultMetrics, Registry } from 'prom-client';

import { releaseGcObservers } from '../../test/utils/release-gc-observers';

/**
 * The in-band suites that boot the application die with "JavaScript heap out of memory" (CI exit
 * 134) when prom-client's GC observer outlives its test file; see test/utils/release-gc-observers.ts.
 */
describe('jest: observers are released between app-booting test files', () => {
  const root = join(__dirname, '..', '..');

  it.each([
    ['test/jest-e2e.json', '<rootDir>/utils/release-gc-observers.ts'],
    ['test/jest-security.json', '<rootDir>/test/utils/release-gc-observers.ts'],
    ['test/jest-ai-audit.json', '<rootDir>/test/utils/release-gc-observers.ts'],
  ])('%s loads the release hook', (config, setup) => {
    const parsed = JSON.parse(readFileSync(join(root, config), 'utf8')) as {
      setupFilesAfterEnv?: string[];
    };
    expect(parsed.setupFilesAfterEnv).toContain(setup);
  });

  it('disconnects the observer prom-client starts and cannot stop itself', () => {
    const disconnect = jest.spyOn(PerformanceObserver.prototype, 'disconnect');
    try {
      collectDefaultMetrics({ register: new Registry() });
      expect(disconnect).not.toHaveBeenCalled();

      releaseGcObservers();

      expect(disconnect).toHaveBeenCalledTimes(1);
    } finally {
      disconnect.mockRestore();
    }
  });
});
