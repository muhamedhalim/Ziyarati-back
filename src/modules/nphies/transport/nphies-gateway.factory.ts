import { Inject, Injectable } from '@nestjs/common';

import {
  NPHIES_GATEWAY_PROVIDERS,
  NphiesEnvironment,
  NphiesGatewayProvider,
} from './nphies-gateway.provider.interface';

export interface NphiesProcessSettings {
  /** `NPHIES_ENVIRONMENT`: the single process-wide switch. */
  environment: 'disabled' | NphiesEnvironment;
  /** `NODE_ENV`. */
  nodeEnv: string;
}

/** Settings injection token (a plain object read from configuration at boot). */
export const NPHIES_PROCESS_SETTINGS = Symbol('NPHIES_PROCESS_SETTINGS');

/**
 * Resolves the one gateway bound in this process (task T058; XCI, NC-1). Mirrors
 * `payments/providers/payment-gateway.factory.ts` but fails CLOSED in every doubtful case:
 * the simulator is unbindable when `NODE_ENV=production`, and a missing implementation never falls back
 * to another one.
 */
@Injectable()
export class NphiesGatewayFactory {
  constructor(
    @Inject(NPHIES_GATEWAY_PROVIDERS)
    private readonly providers: NphiesGatewayProvider[],
    @Inject(NPHIES_PROCESS_SETTINGS)
    private readonly settings: NphiesProcessSettings,
  ) {
    this.assertBindable();
  }

  /** Boot-time check: throws so a misconfigured process never starts. */
  assertBindable(): void {
    const { environment, nodeEnv } = this.settings;
    if (environment === 'simulated' && nodeEnv === 'production') {
      throw new Error(
        'NPHIES_ENVIRONMENT is "simulated" but NODE_ENV is "production": the simulator must never run in production.',
      );
    }
    if (environment === 'disabled') return;
    const matching = this.providers.filter(
      (p) => p.environment === environment,
    );
    if (matching.length !== 1) {
      throw new Error(
        `NPHIES_ENVIRONMENT is "${environment}" but ${matching.length} gateway provider(s) are registered for it; exactly one is required.`,
      );
    }
    if (
      nodeEnv === 'production' &&
      this.providers.some((p) => p.environment === 'simulated')
    ) {
      // A simulator registered in a production process is itself a defect, bound or not.
      throw new Error(
        'The NPHIES simulator is registered in a production process; remove it from the module providers.',
      );
    }
  }

  /** The provider of this process, or `null` while NPHIES is disabled. */
  resolve(): NphiesGatewayProvider | null {
    if (this.settings.environment === 'disabled') return null;
    const provider = this.providers.find(
      (p) => p.environment === this.settings.environment,
    );
    if (!provider) {
      throw new Error(
        `No NPHIES gateway provider is bound for "${this.settings.environment}".`,
      );
    }
    return provider;
  }
}
