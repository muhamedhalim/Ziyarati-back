import { Module } from '@nestjs/common';

import { StorageModule } from '../storage/storage.module';

import { DeviceRecoveryService } from './onboarding/device-recovery.service';
import { ZatcaArtifactsService } from './submission/zatca-artifacts.service';
import { ZatcaInvariantSweeperService } from './submission/zatca-invariant-sweeper.service';
import { ZatcaReconciliationService } from './submission/zatca-reconciliation.service';
import { ZatcaSubmissionService } from './submission/zatca-submission.service';
import { WafeqZatcaClient } from './wafeq/wafeq-zatca.client';
import { ZatcaConfig } from './zatca.config';

/**
 * The part of e-invoicing the background worker needs as much as the API does: the provider seam
 * and the services that file documents. No controller lives here.
 */
@Module({
  imports: [StorageModule],
  providers: [
    ZatcaConfig,
    WafeqZatcaClient,
    DeviceRecoveryService,
    ZatcaSubmissionService,
    ZatcaArtifactsService,
    ZatcaInvariantSweeperService,
    ZatcaReconciliationService,
  ],
  exports: [
    ZatcaConfig,
    WafeqZatcaClient,
    DeviceRecoveryService,
    ZatcaSubmissionService,
    ZatcaArtifactsService,
    ZatcaInvariantSweeperService,
    ZatcaReconciliationService,
  ],
})
export class ZatcaCoreModule {}
