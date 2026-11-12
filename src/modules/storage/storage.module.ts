import { Module } from '@nestjs/common';

import { StorageLedgerReconcileService } from './storage-ledger-reconcile.service';
import { StorageLedgerService } from './storage-ledger.service';
import { StoragePurgeService } from './storage-purge.service';
import { StorageService } from './storage.service';
import { UploadsController } from './uploads.controller';
import { VerificationAuditModule } from '../verification-audit/verification-audit.module';

/**
 * Private object storage (Amazon S3, S3-compatible).
 *
 * Exposes the generic `/uploads` gateway and exports {@link StorageService} so
 * domain modules (e.g. tenant verification) can verify, sign, and delete the
 * objects they reference. ConfigService + TenantContextService are global, and
 * RolesGuard resolves from the global Reflector — mirroring TenantModule.
 */
@Module({
  imports: [VerificationAuditModule],
  controllers: [UploadsController],
  // SUB-09: the per-tenant storage ledger (real bytes) sits in front of every upload.
  providers: [
    StoragePurgeService,
    StorageLedgerService,
    StorageLedgerReconcileService,
    StorageService,
  ],
  exports: [
    StorageService,
    StoragePurgeService,
    StorageLedgerService,
    StorageLedgerReconcileService,
  ],
})
export class StorageModule {}
