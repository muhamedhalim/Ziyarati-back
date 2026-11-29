import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';

export type CertExpirySeverity = 'SEV1' | 'SEV2' | 'SEV3';

/**
 * Thresholds in days. PLANNING DEFAULTS (research R-24: SEV3 under 30 days, SEV2 under 7 days); the owner has not
 * approved them (T017), so they are configuration, never a literal at the decision site.
 */
export interface CertExpiryThresholds {
  sev3Days: number;
  sev2Days: number;
}

export const DEFAULT_CERT_EXPIRY_THRESHOLDS: CertExpiryThresholds = {
  sev3Days: 30,
  sev2Days: 7,
};

/** One alert: ids and numbers only, never a subject, serial, key or tenant name. */
export interface CertExpiryAlert {
  severity: CertExpirySeverity;
  credentialId: string;
  providerProfileId: string;
  daysToExpiry: number;
}

export interface CertExpiryReport {
  scanned: number;
  /** Whole days to the soonest ACTIVE certificate (negative when expired); null when there is none. */
  minDaysToExpiry: number | null;
  alerts: CertExpiryAlert[];
}

const DAY_MS = 86_400_000;

/** Pure: the severity of one certificate, or null when no alert applies. */
export function certExpirySeverity(input: {
  daysToExpiry: number;
  productionEnabled: boolean;
  environment: string;
  thresholds: CertExpiryThresholds;
}): CertExpirySeverity | null {
  const { daysToExpiry, thresholds } = input;
  if (daysToExpiry < 0) {
    // SEV1 only when the expired certificate is the one production traffic would use (R-24).
    return input.productionEnabled && input.environment === 'production'
      ? 'SEV1'
      : 'SEV2';
  }
  if (daysToExpiry < thresholds.sev2Days) return 'SEV2';
  if (daysToExpiry < thresholds.sev3Days) return 'SEV3';
  return null;
}

/**
 * The daily certificate-expiry scan (spec 020, T167, SEC-CHK010). It reads the validity window of ACTIVE credentials
 * and NOTHING else: the key and the chain columns are never selected, so there is no decryption and no key material in
 * memory. Alert lines carry credential and profile ids and a day count; the marker `[nphies-alert]` is the stable key
 * for the log-metric filter (the alarm definitions are in the incident runbook; nothing is deployed here).
 */
@Injectable()
export class NphiesCertificateExpiryService {
  private readonly logger = new Logger('NphiesCertExpiry');

  constructor(
    @InjectDataSource() private readonly dataSource: DataSource,
    private readonly config: ConfigService,
  ) {}

  thresholds(): CertExpiryThresholds {
    const sev3 = Number(this.config.get('NPHIES_CERT_WARN_SEV3_DAYS'));
    const sev2 = Number(this.config.get('NPHIES_CERT_WARN_SEV2_DAYS'));
    const sev3Days =
      Number.isFinite(sev3) && sev3 > 0
        ? sev3
        : DEFAULT_CERT_EXPIRY_THRESHOLDS.sev3Days;
    const sev2Days =
      Number.isFinite(sev2) && sev2 > 0
        ? Math.min(sev2, sev3Days)
        : Math.min(DEFAULT_CERT_EXPIRY_THRESHOLDS.sev2Days, sev3Days);
    return { sev3Days, sev2Days };
  }

  async scan(now: Date = new Date()): Promise<CertExpiryReport> {
    const thresholds = this.thresholds();
    const rows: Array<{
      id: string;
      provider_profile_id: string;
      not_after: Date;
      environment: string;
      production_enabled: boolean;
    }> = await this.dataSource.query(
      `SELECT c.id, c.provider_profile_id, c.not_after, p.environment, p.production_enabled
         FROM nphies_provider_credentials c
         JOIN nphies_provider_profiles p ON p.id = c.provider_profile_id AND p."tenantId" = c."tenantId"
        WHERE c.state = 'ACTIVE' AND c.not_after IS NOT NULL`,
    );

    const alerts: CertExpiryAlert[] = [];
    let min: number | null = null;
    for (const r of rows) {
      const daysToExpiry = Math.floor(
        (new Date(r.not_after).getTime() - now.getTime()) / DAY_MS,
      );
      if (min === null || daysToExpiry < min) min = daysToExpiry;
      const severity = certExpirySeverity({
        daysToExpiry,
        productionEnabled: r.production_enabled,
        environment: r.environment,
        thresholds,
      });
      if (severity) {
        alerts.push({
          severity,
          credentialId: r.id,
          providerProfileId: r.provider_profile_id,
          daysToExpiry,
        });
      }
    }
    for (const a of alerts) {
      const line = `[nphies-alert] NPHIES_CERT_EXPIRY severity=${a.severity} credential=${a.credentialId} profile=${a.providerProfileId} days=${a.daysToExpiry}`;
      if (a.severity === 'SEV3') this.logger.warn(line);
      else this.logger.error(line);
    }
    return { scanned: rows.length, minDaysToExpiry: min, alerts };
  }
}
