import { Inject, Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';

import { NphiesProviderCredential } from '../../../entities/Nphies/NphiesProviderCredential';
import { NphiesProviderProfile } from '../../../entities/Nphies/NphiesProviderProfile';
import { AccessControlService } from '../../subscription-billing/access-control.service';
import { FeatureFlagService } from '../../subscription-billing/feature-flag.service';
import { FeatureKey } from '../../subscription-billing/feature-registry';
import { AccessSource } from '../../subscription-billing/tenant-access-decision';
import { isObaSafeIdentifier } from '../fhir/__fixtures__/synthetic-identifiers';
import { NPHIES_PROCESS_SETTINGS } from './nphies-gateway.factory';
import type { NphiesProcessSettings } from './nphies-gateway.factory';
import { NphiesClientCredential } from './nphies-gateway.provider.interface';

/**
 * The transmit guard (spec 020, tasks T061 and T062). It decides, BEFORE any socket is opened, whether one
 * message may be sent now. A refusal never changes the message state and never consumes the resend budget:
 * the caller records the event and leaves the message `READY` or `OUTCOME_UNKNOWN`, and the maintenance
 * sweep (T087) re-drives it once the condition clears.
 */

export type GuardRefusal =
  | 'ENVIRONMENT_MISMATCH'
  | 'OBA_MODE_NOT_CONFIRMED'
  | 'TRANSMISSION_DISABLED'
  | 'NO_USABLE_CREDENTIAL';

export type DisabledSwitch =
  | 'ENTITLEMENT'
  | 'FEATURE_FLAG'
  | 'BRANCH_FLAG'
  | 'PRODUCTION_ENABLED';

export interface CredentialFacts {
  environment: string;
  state: string;
  notBefore: Date | null;
  notAfter: Date | null;
  hasKeyMaterial: boolean;
}

export interface TransmitFacts {
  /** `NPHIES_ENVIRONMENT` of this process. */
  processEnvironment: 'disabled' | 'simulated' | 'oba' | 'production';
  /** Environment of the provider profile that owns the message. */
  profileEnvironment: string;
  entitlementOn: boolean;
  featureFlagOn: boolean;
  /** `nphies_provider_profiles.branch_enabled`: the clinic's switch for this profile's branch scope. */
  branchEnabled: boolean;
  /** `nphies_provider_profiles.production_enabled`. Only consulted in `production`. */
  productionEnabled: boolean;
  credential: CredentialFacts | null;
  now: Date;
}

export type GuardDecision =
  | { allowed: true }
  | { allowed: false; refusal: GuardRefusal; disabledSwitch?: DisabledSwitch };

/** ACTIVE, inside its validity window, with key material present. */
export function isCredentialUsable(
  c: CredentialFacts | null,
  now: Date,
): boolean {
  if (!c || c.state !== 'ACTIVE' || !c.hasKeyMaterial) return false;
  if (c.notBefore && now < c.notBefore) return false;
  if (c.notAfter && now > c.notAfter) return false;
  return true;
}

/**
 * Pure decision. The order is: environment, the enablement switches (tenant entitlement, tenant feature grant, branch
 * flag, production enablement: each independent and mandatory), then the credential.
 */
export function decideTransmit(f: TransmitFacts): GuardDecision {
  if (f.processEnvironment === 'disabled') {
    return {
      allowed: false,
      refusal: 'TRANSMISSION_DISABLED',
      disabledSwitch: 'FEATURE_FLAG',
    };
  }
  if (f.profileEnvironment !== f.processEnvironment) {
    return { allowed: false, refusal: 'ENVIRONMENT_MISMATCH' };
  }
  // The OBA transport and identity mode is not built until NPHIES confirms it (T063). Before that, the `oba`
  // process still refuses a credential tagged for another environment (T196, Q2 reverse direction).
  if (f.processEnvironment === 'oba') {
    if (f.credential && f.credential.environment !== f.processEnvironment) {
      return { allowed: false, refusal: 'ENVIRONMENT_MISMATCH' };
    }
    return { allowed: false, refusal: 'OBA_MODE_NOT_CONFIRMED' };
  }
  // The three switches (R-28). Any one off: no connection, no state change, no resend budget used.
  if (!f.entitlementOn) {
    return {
      allowed: false,
      refusal: 'TRANSMISSION_DISABLED',
      disabledSwitch: 'ENTITLEMENT',
    };
  }
  if (!f.featureFlagOn) {
    return {
      allowed: false,
      refusal: 'TRANSMISSION_DISABLED',
      disabledSwitch: 'FEATURE_FLAG',
    };
  }
  if (!f.branchEnabled) {
    return {
      allowed: false,
      refusal: 'TRANSMISSION_DISABLED',
      disabledSwitch: 'BRANCH_FLAG',
    };
  }
  if (f.processEnvironment === 'production' && !f.productionEnabled) {
    return {
      allowed: false,
      refusal: 'TRANSMISSION_DISABLED',
      disabledSwitch: 'PRODUCTION_ENABLED',
    };
  }
  // A client certificate is always required in production; `simulated` needs none.
  if (f.processEnvironment === 'production') {
    if (!f.credential || f.credential.environment !== f.processEnvironment) {
      return { allowed: false, refusal: 'NO_USABLE_CREDENTIAL' };
    }
    if (!isCredentialUsable(f.credential, f.now)) {
      return { allowed: false, refusal: 'NO_USABLE_CREDENTIAL' };
    }
  }
  return { allowed: true };
}

export interface ObaPersistenceFacts {
  processEnvironment: TransmitFacts['processEnvironment'];
  /** Environment tag of the tenant's provider profile, when the write is profile-scoped. */
  profileEnvironment?: string | null;
  /** Environment tag of the credential involved, when any. */
  credentialEnvironment?: string | null;
  /** Patient / member identifiers about to be persisted or sent. */
  identifiers?: readonly string[];
}

/**
 * Pre-persistence guard for the `oba` process (T196, Q36). Production-tagged tenants, credentials or data are
 * refused BEFORE anything is written. Outside `oba` it allows (other environments have their own guards).
 * Values are never echoed in the reason.
 */
export function decideObaPersistence(f: ObaPersistenceFacts): GuardDecision {
  if (f.processEnvironment !== 'oba') return { allowed: true };
  if (f.profileEnvironment && f.profileEnvironment !== 'oba') {
    return { allowed: false, refusal: 'ENVIRONMENT_MISMATCH' };
  }
  if (f.credentialEnvironment && f.credentialEnvironment !== 'oba') {
    return { allowed: false, refusal: 'ENVIRONMENT_MISMATCH' };
  }
  if ((f.identifiers ?? []).some((v) => !isObaSafeIdentifier(v))) {
    return { allowed: false, refusal: 'ENVIRONMENT_MISMATCH' };
  }
  return { allowed: true };
}

/** Reads the facts for one message and applies `decideTransmit`. Fresh reads on every call: no caching. */
@Injectable()
export class TransmitGuardService {
  constructor(
    @InjectRepository(NphiesProviderProfile)
    private readonly profiles: Repository<NphiesProviderProfile>,
    @InjectRepository(NphiesProviderCredential)
    private readonly credentials: Repository<NphiesProviderCredential>,
    private readonly accessControl: AccessControlService,
    private readonly featureFlags: FeatureFlagService,
    @Inject(NPHIES_PROCESS_SETTINGS)
    private readonly settings: NphiesProcessSettings,
  ) {}

  async check(
    tenantId: string,
    providerProfileId: string,
    now: Date = new Date(),
  ): Promise<GuardDecision> {
    const profile = await this.profiles.findOne({
      where: { id: providerProfileId, tenantId },
    });
    if (!profile) {
      return { allowed: false, refusal: 'ENVIRONMENT_MISMATCH' };
    }
    const entitlement = await this.accessControl.resolve(
      tenantId,
      FeatureKey.NPHIES,
    );
    // The tenant switch is on when a super admin granted NPHIES to this clinic,
    // OR when the clinic's own paid plan includes Insurance
    // (`subscription_plans.insurance_enabled`, owner decision 2026-12-04): the
    // plan toggle IS the super admin's per-plan grant, so a subscriber needs no
    // second, per-clinic grant. Under a subscription the decision only admits
    // NPHIES when that column is on. Trial, admin free access and the retained
    // FREE mode still need the explicit grant here, as before.
    const flagOn =
      (entitlement.allowed === true &&
        entitlement.source === AccessSource.ACTIVE_SUBSCRIPTION) ||
      (await this.featureFlags.isGranted(tenantId, FeatureKey.NPHIES));
    const cred = await this.credentials.findOne({
      where: { tenantId, providerProfileId, state: 'ACTIVE' },
    });
    return decideTransmit({
      processEnvironment: this.settings.environment,
      profileEnvironment: profile.environment,
      entitlementOn: entitlement.allowed === true,
      featureFlagOn: flagOn,
      branchEnabled: profile.branchEnabled === true,
      productionEnabled: profile.productionEnabled === true,
      credential: cred
        ? {
            environment: cred.environment,
            state: cred.state,
            notBefore: cred.notBefore,
            notAfter: cred.notAfter,
            hasKeyMaterial: !!cred.privateKeyEnc && !!cred.certificateChainEnc,
          }
        : null,
      now,
    });
  }
}

/** Shape the worker hands to the gateway after decrypting the active credential in memory. */
export type ResolvedCredential = NphiesClientCredential;
