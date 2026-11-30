import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';

import { ConfigService } from '@nestjs/config';
import { CryptoModule } from '../../common/crypto/crypto.module';
import { NphiesClaim } from '../../entities/Nphies/NphiesClaim';
import { NphiesProviderCredential } from '../../entities/Nphies/NphiesProviderCredential';
import { SubscriptionBillingModule } from '../subscription-billing/subscription-billing.module';
import {
  NphiesCredentialController,
  PlatformNphiesCredentialController,
} from './config/credential.controller';
import {
  NphiesCodeMappingController,
  NphiesPayerController,
  NphiesProviderProfileController,
  NphiesTenantPayerController,
} from './config/settings.controller';
import { NphiesCertificateExpiryService } from './config/cert-expiry.service';
import { NphiesProductionEnableService } from './config/production-enable.service';
import { NphiesEvidenceController } from './messaging/evidence.controller';
import { NphiesQuarantineController } from './messaging/quarantine.controller';
import { NphiesEvidenceCipher } from './messaging/nphies-evidence-cipher.service';
import { NphiesEvidenceRotationService } from './messaging/nphies-evidence-rotation.service';
import { NphiesLedgerService } from './messaging/nphies-ledger.service';
import { NphiesMaintenanceService } from './messaging/nphies-maintenance.service';
import {
  NphiesInboundMatcherService,
  NphiesQuarantineService,
} from './messaging/inbound-matcher.service';
import {
  NPHIES_HTTP_TIMEOUT,
  NPHIES_RESEND_CONFIG,
  NphiesTransmitService,
} from './messaging/nphies-transmit.service';
import { DEFAULT_RESEND_CONFIG } from './messaging/resend-policy';
import { NphiesTransactionPreconditions } from './messaging/transaction-preconditions';
import { NphiesCredentialService } from './config/credential.service';
import {
  NPHIES_PROCESS_SETTINGS,
  NphiesGatewayFactory,
  NphiesProcessSettings,
} from './transport/nphies-gateway.factory';
import { NPHIES_GATEWAY_PROVIDERS } from './transport/nphies-gateway.provider.interface';
import { HttpsNphiesGateway } from './transport/https-nphies.gateway';
import { SimulatedNphiesGateway } from './transport/simulated-nphies.gateway';
import { TransmitGuardService } from './transport/transmit-guard';
import { InsuranceCoverage } from '../../entities/Nphies/InsuranceCoverage';
import { NphiesAuthorization } from '../../entities/Nphies/NphiesAuthorization';
import { NphiesEligibilityCheck } from '../../entities/Nphies/NphiesEligibilityCheck';
import { NphiesCode } from '../../entities/Nphies/NphiesCode';
import { NphiesCodeMapping } from '../../entities/Nphies/NphiesCodeMapping';
import { NphiesCodeSystem } from '../../entities/Nphies/NphiesCodeSystem';
import { NphiesPayer } from '../../entities/Nphies/NphiesPayer';
import { NphiesTenantPayer } from '../../entities/Nphies/NphiesTenantPayer';
import { NphiesPractitionerIdentity } from '../../entities/Nphies/NphiesPractitionerIdentity';
import { NphiesProviderProfile } from '../../entities/Nphies/NphiesProviderProfile';
import { ActivityLogModule } from '../activity-log/activity-log.module';
import { NphiesCoverageController } from './coverage/coverage.controller';
import { CoverageService } from './coverage/coverage.service';
import { NphiesAuthorizationController } from './authorization/authorization.controller';
import { AuthorizationService } from './authorization/authorization.service';
import { PreauthLinkService } from './authorization/preauth-link.service';
import { AdjudicationService } from './claims/adjudication.service';
import { ClaimSnapshotService } from './claims/claim-snapshot.service';
import { NphiesClaimController } from './claims/claim.controller';
import { ClaimService } from './claims/claim.service';
import { NphiesBranchScopeService } from './nphies-branch-scope.service';
import { CommunicationService } from './communication/communication.service';
import { NphiesCommunicationController } from './communication/communication.controller';
import { NphiesInboundService } from './messaging/nphies-inbound.service';
import { NphiesOutcomeMirrorService } from './messaging/nphies-outcome-mirror.service';
import {
  NphiesPollController,
  NphiesStalledController,
} from './messaging/poll.controller';
import { PollService } from './messaging/poll.service';
import { StalledResolutionService } from './messaging/stalled-resolution.service';
import { ClaimSettlementService } from './payments/claim-settlement.service';
import { PaymentNoticeService } from './payments/payment-notice.service';
import { NphiesReconciliationController } from './payments/reconciliation.controller';
import { ReconciliationService } from './payments/reconciliation.service';
import { StorageModule } from '../storage/storage.module';
import { NphiesEligibilityController } from './coverage/eligibility.controller';
import { EligibilityService } from './coverage/eligibility.service';
import { DiagnosisCodingValidator } from './claims/diagnosis-coding.validator';
import { NphiesCodeListImportService } from './config/code-list-import.service';
import { NphiesCodeMappingService } from './config/code-mapping.service';
import { NphiesPayerRegistryService } from './config/payer-registry.service';
import { NphiesTenantPayerService } from './config/tenant-payer.service';
import { PlatformNphiesController } from './config/platform-nphies.controller';
import { NphiesPractitionerIdentityService } from './config/practitioner-identity.service';
import { NphiesProviderProfileService } from './config/provider-profile.service';

/**
 * - `config/`        provider profile, credentials, payer registry, code lists, mappings
 * - `coverage/`      eligibility
 * - `authorization/` prior authorization
 * - `claims/`        claims, adjudication, cancellation
 * - `communication/` NPHIES communication
 * - `payments/`      payment reconciliation and notices
 * - `messaging/`     the exact-bytes message ledger, correlation, polling
 * - `fhir/`          FHIR serialization and validation
 * - `transport/`     the gateway provider and mTLS transport
 *
 * Nothing here contacts NPHIES. The feature stays off by default (`NPHIES_ENVIRONMENT=disabled`).
 * Routes: the platform and credential routes, the coverage routes (T096) and the eligibility routes (T099, T101).
 */
@Module({
  imports: [
    TypeOrmModule.forFeature([
      NphiesProviderProfile,
      NphiesProviderCredential,
      NphiesPractitionerIdentity,
      NphiesPayer,
      NphiesTenantPayer,
      NphiesCodeSystem,
      NphiesCode,
      NphiesCodeMapping,
      InsuranceCoverage,
      NphiesEligibilityCheck,
      NphiesAuthorization,
      NphiesClaim,
    ]),
    ActivityLogModule,
    CryptoModule,
    SubscriptionBillingModule,
    StorageModule,
  ],
  controllers: [
    PlatformNphiesController,
    NphiesCredentialController,
    PlatformNphiesCredentialController,
    NphiesCoverageController,
    NphiesEligibilityController,
    NphiesAuthorizationController,
    NphiesClaimController,
    NphiesCommunicationController,
    NphiesPollController,
    NphiesStalledController,
    NphiesReconciliationController,
    NphiesEvidenceController,
    NphiesQuarantineController,
    NphiesProviderProfileController,
    NphiesPayerController,
    NphiesTenantPayerController,
    NphiesCodeMappingController,
  ],
  providers: [
    NphiesBranchScopeService,
    NphiesEvidenceCipher,
    NphiesEvidenceRotationService,
    NphiesLedgerService,
    NphiesTransmitService,
    NphiesMaintenanceService,
    NphiesInboundMatcherService,
    NphiesQuarantineService,
    NphiesTransactionPreconditions,
    {
      provide: NPHIES_RESEND_CONFIG,
      inject: [ConfigService],
      useFactory: (c: ConfigService) => ({
        ...DEFAULT_RESEND_CONFIG,
        maxResends:
          c.get<number>('NPHIES_RESEND_MAX') ??
          DEFAULT_RESEND_CONFIG.maxResends,
      }),
    },
    {
      provide: NPHIES_HTTP_TIMEOUT,
      inject: [ConfigService],
      // The NPHIES timeout is UNKNOWN (OQ-NET-05): configuration, with a conservative fallback for the simulator.
      useFactory: (c: ConfigService) =>
        c.get<number>('NPHIES_HTTP_TIMEOUT_MS') ?? 30000,
    },
    NphiesCredentialService,
    TransmitGuardService,
    NphiesGatewayFactory,
    {
      provide: NPHIES_PROCESS_SETTINGS,
      inject: [ConfigService],
      useFactory: (c: ConfigService): NphiesProcessSettings => ({
        environment:
          c.get<NphiesProcessSettings['environment']>('NPHIES_ENVIRONMENT') ??
          'disabled',
        nodeEnv: c.get<string>('NODE_ENV') ?? 'development',
      }),
    },
    {
      // Exactly the provider of this process is registered; the simulator is never even constructed in production.
      provide: NPHIES_GATEWAY_PROVIDERS,
      inject: [NPHIES_PROCESS_SETTINGS, ConfigService],
      useFactory: (s: NphiesProcessSettings, c: ConfigService) => {
        if (s.environment === 'simulated')
          return [new SimulatedNphiesGateway()];
        if (s.environment === 'oba')
          return [
            new HttpsNphiesGateway({
              environment: 'oba',
              baseUrl: c.get<string>('NPHIES_OBA_BASE_URL') ?? null,
              egressProxyUrl: c.get<string>('NPHIES_EGRESS_PROXY_URL') ?? null,
            }),
          ];
        if (s.environment === 'production')
          return [
            new HttpsNphiesGateway({
              environment: 'production',
              baseUrl: c.get<string>('NPHIES_PRODUCTION_BASE_URL') ?? null,
              egressProxyUrl: c.get<string>('NPHIES_EGRESS_PROXY_URL') ?? null,
            }),
          ];
        return [];
      },
    },
    NphiesProviderProfileService,
    NphiesProductionEnableService,
    NphiesCertificateExpiryService,
    NphiesPractitionerIdentityService,
    NphiesPayerRegistryService,
    NphiesTenantPayerService,
    NphiesCodeListImportService,
    NphiesCodeMappingService,
    DiagnosisCodingValidator,
    CoverageService,
    EligibilityService,
    AuthorizationService,
    PreauthLinkService,
    ClaimSnapshotService,
    AdjudicationService,
    ClaimService,
    ClaimSettlementService,
    ReconciliationService,
    PaymentNoticeService,
    CommunicationService,
    NphiesInboundService,
    PollService,
    StalledResolutionService,
    NphiesOutcomeMirrorService,
  ],
  exports: [
    NphiesEvidenceCipher,
    NphiesEvidenceRotationService,
    NphiesLedgerService,
    NphiesTransmitService,
    NphiesMaintenanceService,
    NphiesInboundMatcherService,
    NphiesQuarantineService,
    NphiesTransactionPreconditions,
    NphiesCredentialService,
    TransmitGuardService,
    NphiesGatewayFactory,
    NphiesProviderProfileService,
    NphiesProductionEnableService,
    NphiesCertificateExpiryService,
    NphiesPractitionerIdentityService,
    NphiesPayerRegistryService,
    NphiesTenantPayerService,
    NphiesCodeListImportService,
    NphiesCodeMappingService,
    DiagnosisCodingValidator,
    CoverageService,
    EligibilityService,
    AuthorizationService,
    PreauthLinkService,
    ClaimSnapshotService,
    AdjudicationService,
    ClaimService,
    ClaimSettlementService,
    ReconciliationService,
    PaymentNoticeService,
    CommunicationService,
    NphiesInboundService,
    PollService,
    StalledResolutionService,
    NphiesOutcomeMirrorService,
  ],
})
export class NphiesModule {}
