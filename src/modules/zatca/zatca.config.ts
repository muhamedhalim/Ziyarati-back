import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

import { WafeqConfigError } from './wafeq/wafeq-zatca.errors';
import type { ZatcaEnvironment } from './wafeq/wafeq-zatca.types';

/** The most this DEPLOYMENT may do. Each clinic's own stage is narrower and lives in the database. */
export type ZatcaMode = 'disabled' | 'simulation' | 'simulation_and_production';

export const WAFEQ_DEFAULT_API_BASE = 'https://api.wafeq.com/v1';
export const WAFEQ_LIVE_KEY_PREFIX = 'zatca_live_';
export const WAFEQ_SIMULATION_KEY_PREFIX = 'zatca_sim_';

/**
 * Typed accessor for the Wafeq ZATCA configuration (spec 021, plan §D.2), and the one place that
 * decides which key a call may use.
 *
 * `env.validation.ts` already refuses a mis-configured boot. The same rules are repeated here
 * because a script or a test can build this class without that schema, and a wrong key sends a
 * clinic's document to the wrong tax environment, where it cannot be deleted.
 */
@Injectable()
export class ZatcaConfig {
  constructor(private readonly config: ConfigService) {}

  get mode(): ZatcaMode {
    const raw = this.trimmed('WAFEQ_ZATCA_MODE');
    return raw === 'simulation' || raw === 'simulation_and_production'
      ? raw
      : 'disabled';
  }

  get apiBase(): string {
    return (
      this.trimmed('WAFEQ_ZATCA_API_BASE') ?? WAFEQ_DEFAULT_API_BASE
    ).replace(/\/+$/, '');
  }

  /** `X-Wafeq-Organization`; only needed when the key covers several organisations. */
  get organizationId(): string | undefined {
    return this.trimmed('WAFEQ_ZATCA_ORGANIZATION_ID');
  }

  get timeoutMs(): number {
    return this.positiveInt('WAFEQ_ZATCA_TIMEOUT_MS', 30_000);
  }

  /** Device registration and renewal call ZATCA synchronously and are slower. */
  get registerTimeoutMs(): number {
    return this.positiveInt('WAFEQ_ZATCA_REGISTER_TIMEOUT_MS', 90_000);
  }

  /** Whether each document is checked against the provider's own totals before it is filed. */
  get validateBeforeReport(): boolean {
    return this.trimmed('WAFEQ_ZATCA_VALIDATE_BEFORE_REPORT') !== 'false';
  }

  /** A simplified invoice must be reported within 24 hours of issue; alert before that. */
  get reportingAlertHours(): number {
    return this.positiveInt('WAFEQ_ZATCA_REPORTING_ALERT_HOURS', 20);
  }

  /**
   * The webhook signing secrets of ONE environment: the current one and, during a rotation, the
   * previous one. Empty means every delivery is refused. Never log the result.
   */
  webhookSecrets(environment: ZatcaEnvironment): string[] {
    const name = `WAFEQ_ZATCA_WEBHOOK_SECRET_${environment.toUpperCase()}`;
    return [this.trimmed(name), this.trimmed(`${name}_PREVIOUS`)].filter(
      (secret): secret is string => !!secret,
    );
  }

  /**
   * The API key for ONE environment. Throws, before any I/O, when the deployment may not talk to
   * that environment or the configured key belongs to the other one. Never log the result.
   */
  apiKeyFor(environment: ZatcaEnvironment): string {
    if (this.mode === 'disabled') {
      throw new WafeqConfigError('DISABLED', 'WAFEQ_ZATCA_MODE is "disabled"');
    }
    if (environment === 'simulation') {
      const key = this.requireKey('WAFEQ_ZATCA_SIMULATION_API_KEY');
      if (key.startsWith(WAFEQ_LIVE_KEY_PREFIX)) {
        throw new WafeqConfigError(
          'KEY_ENVIRONMENT_MISMATCH',
          'WAFEQ_ZATCA_SIMULATION_API_KEY holds a live key',
        );
      }
      // Only a `zatca_sim_` key is bound to simulation by Wafeq itself. Any other key (an
      // accounting `wafeq_` organisation key, an OAuth token) picks its environment from the
      // `X-ZATCA-Environment` header alone, so one wrong header would file in production.
      if (!key.startsWith(WAFEQ_SIMULATION_KEY_PREFIX)) {
        throw new WafeqConfigError(
          'KEY_ENVIRONMENT_MISMATCH',
          `WAFEQ_ZATCA_SIMULATION_API_KEY must start with "${WAFEQ_SIMULATION_KEY_PREFIX}"`,
        );
      }
      return key;
    }
    if (environment !== 'production') {
      throw new WafeqConfigError(
        'ENVIRONMENT_NOT_ALLOWED',
        'Unknown ZATCA environment',
      );
    }
    if (
      this.mode !== 'simulation_and_production' ||
      this.config.get<string>('NODE_ENV') !== 'production'
    ) {
      throw new WafeqConfigError(
        'ENVIRONMENT_NOT_ALLOWED',
        'This deployment may not call the ZATCA production environment',
      );
    }
    const key = this.requireKey('WAFEQ_ZATCA_PRODUCTION_API_KEY');
    if (!key.startsWith(WAFEQ_LIVE_KEY_PREFIX)) {
      throw new WafeqConfigError(
        'KEY_ENVIRONMENT_MISMATCH',
        `WAFEQ_ZATCA_PRODUCTION_API_KEY must start with "${WAFEQ_LIVE_KEY_PREFIX}"`,
      );
    }
    return key;
  }

  private requireKey(name: string): string {
    const key = this.trimmed(name);
    if (!key) {
      throw new WafeqConfigError('NOT_CONFIGURED', `${name} is not set`);
    }
    return key;
  }

  private trimmed(name: string): string | undefined {
    const value = String(this.config.get(name) ?? '').trim();
    return value === '' ? undefined : value;
  }

  private positiveInt(name: string, fallback: number): number {
    const n = Number(this.trimmed(name));
    return Number.isInteger(n) && n > 0 ? n : fallback;
  }
}
