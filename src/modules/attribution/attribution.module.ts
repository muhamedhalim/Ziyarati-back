import { Module } from '@nestjs/common';

import { AttributionReportService } from './attribution-report.service';
import { AttributionService } from './attribution.service';
import { PlatformAttributionController } from './platform-attribution.controller';
import { PublicAttributionController } from './public-attribution.controller';
import { TrackingLinksController } from './tracking-links.controller';
import { TrackingLinksService } from './tracking-links.service';

/**
 * Spec 022 (US11, T075) — campaign tracking links and attribution. Depends on nothing but the
 * database: the booking modules import it to record a confirmed booking, not the reverse.
 */
@Module({
  controllers: [
    PublicAttributionController,
    TrackingLinksController,
    PlatformAttributionController,
  ],
  providers: [
    AttributionService,
    AttributionReportService,
    TrackingLinksService,
  ],
  exports: [AttributionService],
})
export class AttributionModule {}
