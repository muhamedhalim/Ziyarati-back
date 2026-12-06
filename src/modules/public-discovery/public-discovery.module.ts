import { Module } from '@nestjs/common';

import { SchedulingModule } from '../scheduling/scheduling.module';
import { StorageModule } from '../storage/storage.module';
import { SubscriptionBillingModule } from '../subscription-billing/subscription-billing.module';

import { PublicDiscoveryAccessService } from './public-discovery-access.service';
import { PublicDiscoveryFreshnessInterceptor } from './public-discovery-freshness.interceptor';
import { PublicReviewsService } from './public-reviews.service';
import { PublicDiscoveryService } from './public-discovery.service';
import { PublicDiscoveryController } from './public-discovery.controller';

/**
 * Public (anonymous) clinic discovery for the website chat widget. Read-only,
 * raw DataSource queries over existing tenant/branch/service/staff tables — no
 * new entities, no business-logic duplication. Free-slot lookups reuse the
 * tenant's own AvailabilityService (SchedulingModule). `StorageModule` backs
 * the Marketplace avatar proxy (T099, contract C12) — streams private R2
 * bytes, never a presigned URL. `SubscriptionBillingModule` backs the
 * eligibility read model: a clinic without platform access is not offered (SUB-18).
 */
@Module({
  imports: [SchedulingModule, StorageModule, SubscriptionBillingModule],
  controllers: [PublicDiscoveryController],
  providers: [
    PublicDiscoveryService,
    PublicDiscoveryAccessService,
    PublicDiscoveryFreshnessInterceptor,
    PublicReviewsService,
  ],
  exports: [
    PublicDiscoveryService,
    PublicDiscoveryAccessService,
    PublicDiscoveryFreshnessInterceptor,
    PublicReviewsService,
  ],
})
export class PublicDiscoveryModule {}
