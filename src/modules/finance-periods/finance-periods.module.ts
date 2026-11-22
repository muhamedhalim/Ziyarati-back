import { Module } from '@nestjs/common';

import { ActivityLogModule } from '../activity-log/activity-log.module';
import { AnalyticsModule } from '../analytics/analytics.module';
import { FinancePeriodsController } from './finance-periods.controller';
import { FinancePeriodsService } from './finance-periods.service';
import { FinanceSettingsController } from './finance-settings.controller';
import { FinanceSettingsService } from './finance-settings.service';

/**
 * Finance periods and settings. The leaf files in this folder (period lock,
 * approval policy, settings reader, transitions, closed-snapshot reader) are
 * plain functions with no module; this module hosts the settings routes and the
 * month-close orchestration — the ONLY code that depends on analytics (to build
 * the closed-month snapshot) and on compensation (to post the period terms).
 */
@Module({
  imports: [ActivityLogModule, AnalyticsModule],
  controllers: [FinanceSettingsController, FinancePeriodsController],
  providers: [FinanceSettingsService, FinancePeriodsService],
  exports: [FinanceSettingsService, FinancePeriodsService],
})
export class FinancePeriodsModule {}
