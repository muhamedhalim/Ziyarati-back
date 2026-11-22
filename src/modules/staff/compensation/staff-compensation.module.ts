import { Module } from '@nestjs/common';

import { ActivityLogModule } from '../../activity-log/activity-log.module';
import { CompensationAdjustmentsService } from './compensation-adjustments.service';
import { CompensationAgreementsService } from './compensation-agreements.service';
import { CompensationLedgerService } from './compensation-ledger.service';
import { CompensationPayoutsService } from './compensation-payouts.service';
import { CompensationController } from './compensation.controller';

/**
 * Doctor compensation (spec 018, slice 6): versioned agreements, the earned
 * ledger's read model, adjustments, opening balances and payouts. The WRITE
 * hooks (`recordCompensationForCompletedVisit`, `recordCompensationRefundDeduction`)
 * are plain functions over an `EntityManager` (compensation-earning.ts) and need
 * no module. Exports the ledger and agreement services so the staff controller
 * (own statement, legacy commission adapter) and the Financial analytics can use
 * them without importing this module's internals.
 */
@Module({
  imports: [ActivityLogModule],
  controllers: [CompensationController],
  providers: [
    CompensationAgreementsService,
    CompensationLedgerService,
    CompensationAdjustmentsService,
    CompensationPayoutsService,
  ],
  exports: [CompensationAgreementsService, CompensationLedgerService],
})
export class StaffCompensationModule {}
