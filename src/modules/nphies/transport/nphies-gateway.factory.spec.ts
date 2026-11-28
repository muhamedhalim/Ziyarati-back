import {
  NphiesEnvironment,
  NphiesGatewayProvider,
} from './nphies-gateway.provider.interface';
import { NphiesGatewayFactory } from './nphies-gateway.factory';

const fake = (environment: NphiesEnvironment): NphiesGatewayProvider => ({
  environment,
  transmit: jest.fn(),
});

describe('NphiesGatewayFactory (T058, G-4)', () => {
  it('fails at boot when the simulator is bound in production', () => {
    expect(
      () =>
        new NphiesGatewayFactory([fake('simulated')], {
          environment: 'simulated',
          nodeEnv: 'production',
        }),
    ).toThrow(/simulator must never run in production/);
  });

  it('fails at boot when a simulator is merely registered in a production process', () => {
    expect(
      () =>
        new NphiesGatewayFactory([fake('simulated'), fake('production')], {
          environment: 'production',
          nodeEnv: 'production',
        }),
    ).toThrow(/simulator is registered in a production process/);
  });

  it('binds the simulator outside production', () => {
    const sim = fake('simulated');
    const f = new NphiesGatewayFactory([sim], {
      environment: 'simulated',
      nodeEnv: 'test',
    });
    expect(f.resolve()).toBe(sim);
  });

  it('is disabled by default and resolves nothing', () => {
    const f = new NphiesGatewayFactory([], {
      environment: 'disabled',
      nodeEnv: 'production',
    });
    expect(f.resolve()).toBeNull();
  });

  it('never falls back to another environment', () => {
    expect(
      () =>
        new NphiesGatewayFactory([fake('simulated')], {
          environment: 'oba',
          nodeEnv: 'development',
        }),
    ).toThrow(/exactly one is required/);
  });

  it('refuses two providers for the same environment', () => {
    expect(
      () =>
        new NphiesGatewayFactory([fake('production'), fake('production')], {
          environment: 'production',
          nodeEnv: 'production',
        }),
    ).toThrow(/exactly one is required/);
  });

  it('resolves the matching provider', () => {
    const prod = fake('production');
    const f = new NphiesGatewayFactory([prod], {
      environment: 'production',
      nodeEnv: 'production',
    });
    expect(f.resolve()).toBe(prod);
  });
});
