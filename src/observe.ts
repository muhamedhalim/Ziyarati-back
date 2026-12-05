// NestJS Observe is opt-in: nothing is loaded, instrumented or sent unless both
// credentials are configured (same rule as tracing and OTEL_ENABLED).
//
// The package is published as ESM only, so it is require()d on demand rather than
// imported at the top: Node can require() it, Jest's CommonJS runtime cannot, and
// a static import here made every suite that loads AppModule fail to parse.
import type { DynamicModule } from '@nestjs/common';

type ObserveSdk = ReturnType<
  (typeof import('@nestjs/observe'))['createObserveModule']
>;

let sdk: ObserveSdk | undefined;

export function isObserveEnabled(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  // Test processes never report, even on a machine whose .env holds real keys.
  if (env.NODE_ENV === 'test') return false;
  return Boolean(env.OBSERVE_APP_KEY?.trim() && env.OBSERVE_APP_SECRET?.trim());
}

/** One instance per process: the module and the instrument must come from the same factory. */
function loadSdk(): ObserveSdk {
  if (!sdk) {
    type Sdk = typeof import('@nestjs/observe');
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const observe = require('@nestjs/observe') as Sdk;
    sdk = observe.createObserveModule();
  }
  return sdk;
}

/**
 * For AppModule's `imports`. Call it below ConfigModule.forRoot, which loads .env
 * into process.env.
 */
export function observeImports(): DynamicModule[] {
  if (!isObserveEnabled()) return [];
  return [
    loadSdk().ObserveModule.forRoot({
      appKey: process.env.OBSERVE_APP_KEY,
      appSecret: process.env.OBSERVE_APP_SECRET,
      serviceId: 'ziyaratech',
    }),
  ];
}

/** For `NestFactory.create(..., { instrument })`; undefined leaves Nest uninstrumented. */
export function observeInstrument():
  | ObserveSdk['ObserveInstrument']
  | undefined {
  return isObserveEnabled() ? loadSdk().ObserveInstrument : undefined;
}
