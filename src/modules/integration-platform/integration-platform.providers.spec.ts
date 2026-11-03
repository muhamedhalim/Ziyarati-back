describe('INTEGRATION_PROVIDERS — test OAuth provider (BUG-15)', () => {
  const load = (flag: string | undefined) => {
    const saved = process.env.INTEGRATION_OAUTH_TEST_PROVIDER;
    if (flag === undefined) delete process.env.INTEGRATION_OAUTH_TEST_PROVIDER;
    else process.env.INTEGRATION_OAUTH_TEST_PROVIDER = flag;
    try {
      let mod!: typeof import('./integration-platform.constants');
      jest.isolateModules(() => {
        mod = require('./integration-platform.constants');
      });
      return mod;
    } finally {
      if (saved === undefined) delete process.env.INTEGRATION_OAUTH_TEST_PROVIDER;
      else process.env.INTEGRATION_OAUTH_TEST_PROVIDER = saved;
    }
  };

  it('is selectable only when the non-production flag is on', () => {
    expect(load('true').INTEGRATION_PROVIDER_KEYS).toContain('test_oauth');
    expect(load('true').getProvider('test_oauth')).toMatchObject({ oauth: true, authTypes: ['oauth2'] });
  });

  it.each([undefined, 'false'])('is absent otherwise (flag=%s)', (flag) => {
    const mod = load(flag);
    expect(mod.INTEGRATION_PROVIDER_KEYS).toEqual(['generic_rest', 'custom']);
    expect(mod.getProvider('test_oauth')).toBeUndefined();
  });
});
