/**
 * F-50 / R2-1: login and refresh carry their own per-client ceilings, tighter than the app-wide 300/min.
 * The limit is relaxed under NODE_ENV=test (shared e2e bucket), so the production values are checked by
 * loading the modules with NODE_ENV=production.
 */
describe('auth credential endpoints per-client throttle (F-50)', () => {
  const original = process.env.NODE_ENV;
  afterEach(() => {
    process.env.NODE_ENV = original;
    jest.resetModules();
  });

  function load() {
    jest.resetModules();
    process.env.NODE_ENV = 'production';
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { AuthController } = require('./auth.controller');
    const meta = (fn: unknown, key: string) =>
      Reflect.getMetadata(key, fn as object) as number | undefined;
    return {
      login: AuthController.prototype.login,
      refresh: AuthController.prototype.refresh,
      meta,
    };
  }

  it('login is capped at 20 per minute per client in production', () => {
    const { login, meta } = load();
    expect(meta(login, 'THROTTLER:LIMITdefault')).toBe(20);
    expect(meta(login, 'THROTTLER:TTLdefault')).toBe(60_000);
  });

  it('refresh is capped at 60 per minute per client in production', () => {
    const { refresh, meta } = load();
    expect(meta(refresh, 'THROTTLER:LIMITdefault')).toBe(60);
    expect(meta(refresh, 'THROTTLER:TTLdefault')).toBe(60_000);
  });

  it('is relaxed under NODE_ENV=test so e2e bursts do not trip it', () => {
    process.env.NODE_ENV = 'test';
    jest.resetModules();
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { LOGIN_THROTTLE } = require('./auth-abuse.constants');
    expect(LOGIN_THROTTLE.default.limit).toBeGreaterThan(1000);
  });
});
