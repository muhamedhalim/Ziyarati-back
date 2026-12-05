import { execFileSync } from 'node:child_process';
import { join } from 'node:path';

import { isObserveEnabled, observeImports, observeInstrument } from './observe';

const CONFIGURED = {
  NODE_ENV: 'production',
  OBSERVE_APP_KEY: 'test-app-key',
  OBSERVE_APP_SECRET: 'test-app-secret',
};

describe('NestJS Observe is opt-in', () => {
  const original = { ...process.env };
  afterEach(() => {
    process.env = { ...original };
  });

  it('is enabled only when both credentials are set', () => {
    expect(isObserveEnabled(CONFIGURED)).toBe(true);
    expect(isObserveEnabled({ NODE_ENV: 'production' })).toBe(false);
    expect(isObserveEnabled({ ...CONFIGURED, OBSERVE_APP_KEY: '' })).toBe(
      false,
    );
    expect(isObserveEnabled({ ...CONFIGURED, OBSERVE_APP_SECRET: '  ' })).toBe(
      false,
    );
  });

  it('never reports from a test process', () => {
    expect(isObserveEnabled({ ...CONFIGURED, NODE_ENV: 'test' })).toBe(false);
  });

  // Jest cannot parse the ESM-only package, so returning at all proves it was not loaded.
  it('adds no module and no instrument, and does not load the SDK, when off', () => {
    process.env.NODE_ENV = 'production';
    delete process.env.OBSERVE_APP_KEY;
    delete process.env.OBSERVE_APP_SECRET;
    expect(observeImports()).toEqual([]);
    expect(observeInstrument()).toBeUndefined();
  });

  // The enabled path runs in a real Node process, which is what production uses to require() ESM.
  it('loads the SDK from CommonJS on this Node runtime when configured', () => {
    const script = [
      "const o = require('./src/observe');",
      'const [m] = o.observeImports();',
      'process.stdout.write(JSON.stringify({ module: typeof m.module, instrument: typeof o.observeInstrument() }));',
    ].join('\n');
    const out = execFileSync(
      process.execPath,
      ['-r', 'ts-node/register/transpile-only', '-e', script],
      {
        cwd: join(__dirname, '..'),
        env: { ...process.env, ...CONFIGURED },
        encoding: 'utf8',
        timeout: 60_000,
      },
    );
    expect(JSON.parse(out.slice(out.lastIndexOf('{"module"')))).toEqual({
      module: 'function',
      instrument: 'object',
    });
  }, 90_000);
});
