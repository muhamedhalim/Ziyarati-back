import { Injectable } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';

import { AccessControlService } from '../subscription-billing/access-control.service';
import { FeatureFlagService } from '../subscription-billing/feature-flag.service';
import { FeatureKey } from '../subscription-billing/feature-registry';
import { SupportClinicResolver } from './support-clinic.resolver';

/**
 * THE R-21 ALLOW-LIST (spec 020, T174; research R-21; Constitution XC, XCII). Every field of the response is named here
 * and `support-nphies.service.spec.ts` snapshots these key sets, so adding a field fails the build until it is reviewed.
 * Excluded for ever: evidence bytes and any FHIR payload, key material, chain and passphrase, patient names, national ids,
 * member ids, coverage details, diagnoses, service codes, amounts, attachments, communication content, and the quarantine
 * summary text.
 */
export interface SupportNphiesProfile {
  id: string;
  environment: string;
  branchId: string | null;
  /** The three switches: the plan entitlement (with the clinic grant), the clinic's own flag and the production gate. */
  switches: {
    entitlementOn: boolean;
    branchEnabled: boolean;
    productionEnabled: boolean;
  };
  licencePresent: boolean;
  credential: {
    state: string;
    /** First 12 hex characters of the SHA-256 fingerprint: enough to tell two certificates apart, not to forge one. */
    fingerprintPrefix: string | null;
    notAfter: Date | null;
    daysToExpiry: number | null;
  } | null;
}

export interface SupportNphiesOpenMessage {
  messageId: string;
  eventCode: string;
  state: string;
  attemptCount: number;
  createdAt: Date;
  updatedAt: Date;
  /** The latest reason code on the message's event trail: a coded value, never a payload. */
  lastReasonCode: string | null;
  correlationId: string | null;
}

export interface SupportNphiesDiagnostics {
  tenantId: string;
  profiles: SupportNphiesProfile[];
  ledgerCounts: Array<{ eventCode: string; state: string; count: number }>;
  openMessages: SupportNphiesOpenMessage[];
  pollRuns: Array<{
    trigger: string;
    result: string | null;
    messagesReceived: number;
    startedAt: Date;
  }>;
  quarantine: Array<{ id: string; reason: string; ageSeconds: number }>;
}

const OPEN_MESSAGE_LIMIT = 50;
const POLL_RUN_LIMIT = 20;
const QUARANTINE_LIMIT = 50;
const DAY_MS = 86_400_000;

/**
 * Cross-tenant, READ-ONLY NPHIES diagnostics for the platform (spec 020, T174, R-21, OD-02). Every query NAMES its
 * columns, so a column added later cannot reach a response by existing. It never selects `private_key_enc`,
 * `certificate_chain_enc`, an evidence body, a payload or a summary text. The target clinic is resolved by
 * `SupportClinicResolver` (404 when unknown), never inferred.
 */
@Injectable()
export class SupportNphiesService {
  constructor(
    @InjectDataSource() private readonly dataSource: DataSource,
    private readonly clinics: SupportClinicResolver,
    private readonly accessControl: AccessControlService,
    private readonly featureFlags: FeatureFlagService,
  ) {}

  async diagnostics(
    tenantId: string,
    now: Date = new Date(),
  ): Promise<SupportNphiesDiagnostics> {
    const clinic = await this.clinics.resolve(tenantId);
    const id = clinic.id;

    const entitlement = await this.accessControl.resolve(id, FeatureKey.NPHIES);
    const flagOn = await this.featureFlags.isGranted(id, FeatureKey.NPHIES);
    const entitlementOn = entitlement.allowed === true && flagOn;

    const profileRows: Array<{
      id: string;
      environment: string;
      branch_id: string | null;
      branch_enabled: boolean;
      production_enabled: boolean;
      licence_present: boolean;
      cred_state: string | null;
      cred_fingerprint: string | null;
      cred_not_after: Date | null;
    }> = await this.dataSource.query(
      `SELECT p.id, p.environment, p."branchId" AS branch_id, p.branch_enabled, p.production_enabled,
              (p.licence_value IS NOT NULL AND p.licence_value <> '') AS licence_present,
              c.state AS cred_state, left(c.fingerprint_sha256, 12) AS cred_fingerprint, c.not_after AS cred_not_after
         FROM nphies_provider_profiles p
         LEFT JOIN LATERAL (
           SELECT state, fingerprint_sha256, not_after
             FROM nphies_provider_credentials
            WHERE provider_profile_id = p.id AND "tenantId" = p."tenantId" AND state IN ('ACTIVE','PENDING')
            ORDER BY (state = 'ACTIVE') DESC, created_at DESC
            LIMIT 1) c ON true
        WHERE p."tenantId" = $1
        ORDER BY p.environment, p.created_at`,
      [id],
    );

    const ledger: Array<{ event_code: string; state: string; n: number }> =
      await this.dataSource.query(
        `SELECT event_code, state, count(*)::int AS n
           FROM nphies_messages WHERE "tenantId" = $1 GROUP BY event_code, state ORDER BY event_code, state`,
        [id],
      );

    const open: Array<{
      id: string;
      event_code: string;
      state: string;
      attempt_count: number;
      created_at: Date;
      updated_at: Date;
      correlation_id: string | null;
      reason_code: string | null;
    }> = await this.dataSource.query(
      `SELECT m.id, m.event_code, m.state, m.attempt_count, m.created_at, m.updated_at, m.correlation_id,
              (SELECT e.reason_code FROM nphies_message_events e
                WHERE e.message_id = m.id AND e."tenantId" = m."tenantId"
                ORDER BY e.event_at DESC LIMIT 1) AS reason_code
         FROM nphies_messages m
        WHERE m."tenantId" = $1 AND m.direction = 'OUTBOUND' AND m.state IN ('OUTCOME_UNKNOWN','STALLED','REJECTED')
        ORDER BY m.updated_at DESC
        LIMIT ${OPEN_MESSAGE_LIMIT}`,
      [id],
    );

    const polls: Array<{
      trigger_kind: string;
      result: string | null;
      messages_received: number;
      started_at: Date;
    }> = await this.dataSource.query(
      `SELECT trigger_kind, result, messages_received, started_at
         FROM nphies_poll_runs WHERE "tenantId" = $1 ORDER BY started_at DESC LIMIT ${POLL_RUN_LIMIT}`,
      [id],
    );

    const held: Array<{ id: string; reason: string; created_at: Date }> =
      await this.dataSource.query(
        `SELECT id, reason, created_at FROM nphies_quarantine
          WHERE "tenantId" = $1 AND status = 'OPEN' ORDER BY created_at ASC LIMIT ${QUARANTINE_LIMIT}`,
        [id],
      );

    return {
      tenantId: id,
      profiles: profileRows.map((r) => ({
        id: r.id,
        environment: r.environment,
        branchId: r.branch_id,
        switches: {
          entitlementOn,
          branchEnabled: r.branch_enabled === true,
          productionEnabled: r.production_enabled === true,
        },
        licencePresent: r.licence_present === true,
        credential: r.cred_state
          ? {
              state: r.cred_state,
              fingerprintPrefix: r.cred_fingerprint,
              notAfter: r.cred_not_after,
              daysToExpiry: r.cred_not_after
                ? Math.floor(
                    (new Date(r.cred_not_after).getTime() - now.getTime()) /
                      DAY_MS,
                  )
                : null,
            }
          : null,
      })),
      ledgerCounts: ledger.map((r) => ({
        eventCode: r.event_code,
        state: r.state,
        count: r.n,
      })),
      openMessages: open.map((r) => ({
        messageId: r.id,
        eventCode: r.event_code,
        state: r.state,
        attemptCount: r.attempt_count,
        createdAt: r.created_at,
        updatedAt: r.updated_at,
        lastReasonCode: r.reason_code,
        correlationId: r.correlation_id,
      })),
      pollRuns: polls.map((r) => ({
        trigger: r.trigger_kind,
        result: r.result,
        messagesReceived: r.messages_received,
        startedAt: r.started_at,
      })),
      quarantine: held.map((r) => ({
        id: r.id,
        reason: r.reason,
        ageSeconds: Math.max(
          0,
          Math.floor((now.getTime() - new Date(r.created_at).getTime()) / 1000),
        ),
      })),
    };
  }
}
