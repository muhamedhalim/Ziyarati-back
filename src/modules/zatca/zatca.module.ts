import { Module } from '@nestjs/common';

import { ActivityLogModule } from '../activity-log/activity-log.module';
import { PlatformModule } from '../platform/platform.module';
import { StorageModule } from '../storage/storage.module';
import { SubscriptionBillingModule } from '../subscription-billing/subscription-billing.module';

import { ZatcaDocumentsController } from './documents/zatca-documents.controller';
import { ZatcaDocumentsService } from './documents/zatca-documents.service';
import { ConnectedAccountService } from './onboarding/connected-account.service';
import { DeviceService } from './onboarding/device.service';
import { ZatcaEligibilityService } from './onboarding/zatca-eligibility.service';
import { ZatcaOnboardingController } from './onboarding/zatca-onboarding.controller';
import { ZatcaStatusService } from './onboarding/zatca-status.service';
import { ZatcaMetricsService } from './monitoring/zatca-metrics.service';
import { ZatcaPlatformController } from './platform/zatca-platform.controller';
import { ZatcaPlatformService } from './platform/zatca-platform.service';
import { ZatcaWebhookController } from './webhooks/zatca-webhook.controller';
import { ZatcaWebhookService } from './webhooks/zatca-webhook.service';
import { ZatcaCoreModule } from './zatca-core.module';

/**
 * Tax-authority reporting through Wafeq (spec 021). VAT itself lives in the payments domain; this
 * module owns the provider, the clinic's onboarding and the reported documents.
 */
@Module({
  imports: [
    PlatformModule,
    SubscriptionBillingModule,
    ActivityLogModule,
    StorageModule,
    ZatcaCoreModule,
  ],
  controllers: [
    ZatcaOnboardingController,
    ZatcaDocumentsController,
    ZatcaWebhookController,
    ZatcaPlatformController,
  ],
  providers: [
    ZatcaEligibilityService,
    ConnectedAccountService,
    DeviceService,
    ZatcaStatusService,
    ZatcaDocumentsService,
    ZatcaMetricsService,
    ZatcaWebhookService,
    ZatcaPlatformService,
  ],
})
export class ZatcaModule {}
