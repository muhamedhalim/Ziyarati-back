import { Module } from '@nestjs/common';

import { ActivityLogModule } from '../activity-log/activity-log.module';
import { CashClosingService } from './cash-closing.service';
import { CashShiftService } from './cash-shift.service';
import { TreasuryAccountsService } from './treasury-accounts.service';
import { TreasuryAdjustmentsService } from './treasury-adjustments.service';
import { TreasuryQueryService } from './treasury-query.service';
import { TreasuryReconciliationService } from './treasury-reconciliation.service';
import { TreasuryTransfersService } from './treasury-transfers.service';
import { TreasuryController } from './treasury.controller';

/**
 * Treasury (spec 018, slice 3). The write-path hooks (`recordTreasuryMovement`,
 * `ensure*`) are plain functions over an `EntityManager` and need no module; this
 * module hosts the routes and their services. BranchScopeModule is global.
 */
@Module({
  imports: [ActivityLogModule],
  controllers: [TreasuryController],
  providers: [
    TreasuryQueryService,
    TreasuryAccountsService,
    TreasuryTransfersService,
    TreasuryAdjustmentsService,
    TreasuryReconciliationService,
    CashClosingService,
    CashShiftService,
  ],
  exports: [TreasuryQueryService],
})
export class TreasuryModule {}
