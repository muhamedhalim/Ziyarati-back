import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';

import { ClinicMarketplaceListing } from '../../entities/SaaS-Core/ClinicMarketplaceListing';
import { ClinicMarketplaceListingEvent } from '../../entities/SaaS-Core/ClinicMarketplaceListingEvent';
import { Tenant } from '../../entities/SaaS-Core/Tenant';
import { EmailModule } from '../email/email.module';
import { PlatformModule } from '../platform/platform.module';
import { StorageModule } from '../storage/storage.module';
import { ClinicListingController } from './clinic-listing.controller';
import { ListingCoverService } from './listing-cover.service';
import { ListingReadinessService } from './listing-readiness.service';
import { MarketplaceListingService } from './marketplace-listing.service';
import { PlatformListingController } from './platform-listing.controller';

/**
 * Spec 022 (US5, T030–T033) — ZiyaraBooking marketplace listing approval. The public gate itself
 * lives with the other public-eligibility fragments (`public-discovery/public-eligibility.ts`) so
 * the discovery and booking modules do not depend on this one.
 */
@Module({
  imports: [
    TypeOrmModule.forFeature([
      ClinicMarketplaceListing,
      ClinicMarketplaceListingEvent,
      Tenant,
    ]),
    EmailModule,
    // PlatformAdminAuditService — the established platform-side audit writer.
    PlatformModule,
    // The cover image (T036) — same private bucket and upload checks as the clinic logo.
    StorageModule,
  ],
  controllers: [ClinicListingController, PlatformListingController],
  providers: [
    ListingReadinessService,
    MarketplaceListingService,
    ListingCoverService,
  ],
  exports: [ListingReadinessService],
})
export class MarketplaceListingModule {}
