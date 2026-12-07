import { validate } from './env.validation';

/** Spec 021 (plan §D.2): what a boot refuses so that no document reaches the wrong tax environment. */
const base = {
  DATABASE_URL: 'postgres://x',
  JWT_ACCESS_SECRET: 'secret',
  JWT_REFRESH_SECRET: 'refresh-secret',
  REDIS_URL: 'redis://localhost:6379',
};

const production = {
  ...base,
  NODE_ENV: 'production',
  AWS_REGION: 'eu-central-1',
  EMAIL_FROM: 'no-reply@example.com',
  FRONTEND_ORIGIN: 'https://app.example.com',
  DB_SSL_CA: '/etc/ssl/certs/db-ca.pem',
  AUTH_REGISTER_OWNER_ENDPOINT_CEILING: 1000,
  JWT_ACCESS_SECRET: 'prod-access-secret-0123456789abcdef0123456789',
  JWT_REFRESH_SECRET: 'prod-refresh-secret-0123456789abcdef012345678',
  CREDENTIALS_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString('base64'),
  PAYMENT_PROVIDER: 'noop',
  ALLOW_PAYMENT_SIMULATOR_IN_PRODUCTION: 'true',
  METRICS_TOKEN: 'a'.repeat(64),
};

const LIVE = 'zatca_live_NotARealSecretValue';
const HOOK = 'whsec_NotARealSecretValue';

describe('env validation: ZATCA (Wafeq)', () => {
  it('is disabled by default and needs nothing', () => {
    expect(validate({ ...base }).WAFEQ_ZATCA_MODE).toBe('disabled');
    expect(validate({ ...base, WAFEQ_ZATCA_MODE: '' }).WAFEQ_ZATCA_MODE).toBe(
      'disabled',
    );
  });

  it('boots in simulation with or without a key', () => {
    expect(() =>
      validate({ ...base, WAFEQ_ZATCA_MODE: 'simulation' }),
    ).not.toThrow();
    expect(() =>
      validate({
        ...production,
        WAFEQ_ZATCA_MODE: 'simulation',
        WAFEQ_ZATCA_SIMULATION_API_KEY: 'zatca_sim_NotARealSecretValue',
      }),
    ).not.toThrow();
  });

  it('allows a live key only in a production runtime that allows production', () => {
    expect(() =>
      validate({
        ...production,
        WAFEQ_ZATCA_MODE: 'simulation_and_production',
        WAFEQ_ZATCA_PRODUCTION_API_KEY: LIVE,
      }),
    ).not.toThrow();
  });

  it.each([
    [
      'production mode outside production',
      { ...base, WAFEQ_ZATCA_MODE: 'simulation_and_production' },
      /requires NODE_ENV=production/,
    ],
    [
      'a live key outside production',
      {
        ...base,
        WAFEQ_ZATCA_MODE: 'simulation',
        WAFEQ_ZATCA_PRODUCTION_API_KEY: LIVE,
      },
      /may only be set/,
    ],
    [
      'a live key while production is not allowed',
      {
        ...production,
        WAFEQ_ZATCA_MODE: 'simulation',
        WAFEQ_ZATCA_PRODUCTION_API_KEY: LIVE,
      },
      /may only be set/,
    ],
    [
      'a simulation key in the production slot',
      {
        ...production,
        WAFEQ_ZATCA_MODE: 'simulation_and_production',
        WAFEQ_ZATCA_PRODUCTION_API_KEY: 'zatca_sim_NotARealSecretValue',
      },
      /must start with "zatca_live_"/,
    ],
    [
      'a live key in the simulation slot',
      {
        ...base,
        WAFEQ_ZATCA_MODE: 'simulation',
        WAFEQ_ZATCA_SIMULATION_API_KEY: LIVE,
      },
      /holds a live key/,
    ],
    [
      'an accounting (organisation) key in the simulation slot',
      {
        ...base,
        WAFEQ_ZATCA_MODE: 'simulation',
        WAFEQ_ZATCA_SIMULATION_API_KEY: 'wafeq_NotARealSecretValue',
      },
      /must start with "zatca_sim_"/,
    ],
    [
      'a plain-http API base',
      { ...base, WAFEQ_ZATCA_API_BASE: 'http://wafeq.example.com/v1' },
      /WAFEQ_ZATCA_API_BASE/,
    ],
    [
      'another API host in production',
      { ...production, WAFEQ_ZATCA_API_BASE: 'https://wafeq.example.com/v1' },
      /WAFEQ_ZATCA_API_BASE/,
    ],
    [
      'a production webhook secret while production is not allowed',
      {
        ...production,
        WAFEQ_ZATCA_MODE: 'simulation',
        WAFEQ_ZATCA_WEBHOOK_SECRET_PRODUCTION: HOOK,
      },
      /may only be set/,
    ],
    [
      'one webhook secret for both environments, even while rotating',
      {
        ...production,
        WAFEQ_ZATCA_MODE: 'simulation_and_production',
        WAFEQ_ZATCA_WEBHOOK_SECRET_SIMULATION_PREVIOUS: HOOK,
        WAFEQ_ZATCA_WEBHOOK_SECRET_PRODUCTION: HOOK,
      },
      /must be different/,
    ],
    [
      'a webhook secret too short to be one',
      { ...base, WAFEQ_ZATCA_WEBHOOK_SECRET_SIMULATION: 'whsec_x' },
      /WAFEQ_ZATCA_WEBHOOK_SECRET_SIMULATION/,
    ],
  ])('refuses %s without echoing a secret', (_, env, expected) => {
    let message = '';
    try {
      validate(env);
    } catch (e) {
      message = (e as Error).message;
    }
    expect(message).toMatch(expected);
    expect(message).not.toContain('NotARealSecretValue');
  });

  it('accepts a loopback simulator outside production', () => {
    expect(() =>
      validate({ ...base, WAFEQ_ZATCA_API_BASE: 'http://127.0.0.1:4010/v1' }),
    ).not.toThrow();
  });
});
