import { Module } from '@nestjs/common';

import { PlatformModule } from '../platform/platform.module';
import { PlatformReviewsController } from './platform-reviews.controller';
import { ReviewModerationService } from './review-moderation.service';

/**
 * Spec 022 (T063) — review moderation and clinic reports. Its own module so the appointment module
 * does not depend on the platform module (`PlatformAdminAuditService`, the platform audit writer).
 * The clinic's report route lives on the existing `ReviewController` and uses this service.
 */
@Module({
  imports: [PlatformModule],
  controllers: [PlatformReviewsController],
  providers: [ReviewModerationService],
  exports: [ReviewModerationService],
})
export class ReviewModerationModule {}
