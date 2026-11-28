import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';

import { NphiesCode } from '../../entities/Nphies/NphiesCode';
import { NphiesCodeMapping } from '../../entities/Nphies/NphiesCodeMapping';
import { NphiesCodeSystem } from '../../entities/Nphies/NphiesCodeSystem';
import { NphiesPayer } from '../../entities/Nphies/NphiesPayer';
import { NphiesTenantPayer } from '../../entities/Nphies/NphiesTenantPayer';
import { NphiesPractitionerIdentity } from '../../entities/Nphies/NphiesPractitionerIdentity';
import { NphiesProviderProfile } from '../../entities/Nphies/NphiesProviderProfile';
import { ActivityLogModule } from '../activity-log/activity-log.module';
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
 * The only routes today are the two super-admin-only platform routes of T046.
 */
@Module({
  imports: [
    TypeOrmModule.forFeature([
      NphiesProviderProfile,
      NphiesPractitionerIdentity,
      NphiesPayer,
      NphiesTenantPayer,
      NphiesCodeSystem,
      NphiesCode,
      NphiesCodeMapping,
    ]),
    ActivityLogModule,
  ],
  controllers: [PlatformNphiesController],
  providers: [
    NphiesProviderProfileService,
    NphiesPractitionerIdentityService,
    NphiesPayerRegistryService,
    NphiesTenantPayerService,
    NphiesCodeListImportService,
    NphiesCodeMappingService,
    DiagnosisCodingValidator,
  ],
  exports: [
    NphiesProviderProfileService,
    NphiesPractitionerIdentityService,
    NphiesPayerRegistryService,
    NphiesTenantPayerService,
    NphiesCodeListImportService,
    NphiesCodeMappingService,
    DiagnosisCodingValidator,
  ],
})
export class NphiesModule {}
