import type { ConfigService } from '@nestjs/config';

import { NoopSmsProvider } from './providers/noop-sms.provider';
import { UnifonicSmsProvider } from './providers/unifonic/unifonic-sms.provider';
import type { SmsProvider } from './sms-provider.interface';

/**
 * Every SMS provider the platform can use. Adding one = an adapter folder under `providers/`, one
 * entry here, one value in the `SMS_PROVIDER` Joi enum (env.validation.ts) and its egress host in
 * subprocessor-register.ts. Nothing in a business module changes
 * (infra/runbooks/sms-provider-switch.md).
 */
export const SMS_PROVIDER_REGISTRY = {
  noop: (_config: Pick<ConfigService, 'get'>) => new NoopSmsProvider(),
  unifonic: (config: Pick<ConfigService, 'get'>) =>
    new UnifonicSmsProvider(config),
} as const satisfies Record<
  string,
  (config: Pick<ConfigService, 'get'>) => SmsProvider
>;

export type SmsProviderName = keyof typeof SMS_PROVIDER_REGISTRY;

export function isSmsProviderName(v: unknown): v is SmsProviderName {
  return typeof v === 'string' && Object.hasOwn(SMS_PROVIDER_REGISTRY, v);
}

/** Builds the provider named by `SMS_PROVIDER` (default noop). Unknown names fail at boot. */
export function createSmsProvider(
  config: Pick<ConfigService, 'get'>,
): SmsProvider {
  const name = config.get<string>('SMS_PROVIDER') || 'noop';
  if (!isSmsProviderName(name)) {
    throw new Error(`SMS_PROVIDER=${name} is not a registered SMS provider`);
  }
  return SMS_PROVIDER_REGISTRY[name](config);
}
