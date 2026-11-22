import { Module } from '@nestjs/common';

import { ActivityLogModule } from '../activity-log/activity-log.module';
import { StorageModule } from '../storage/storage.module';
import { ExpenseCategoriesService } from './expense-categories.service';
import { ExpensePaymentsService } from './expense-payments.service';
import { ExpenseQueryService } from './expense-query.service';
import { ExpensesController } from './expenses.controller';
import { ExpensesService } from './expenses.service';
import { RecurringExpenseGeneratorService } from './recurring-expense-generator.service';
import { RecurringRulesService } from './recurring-rules.service';

/**
 * Expenses (spec 018, slice 4): what the clinic spent. The write-path hooks
 * (`recordExpensePayment`, `recordPayoutFeeExpense`, `syncExpenseBalance`) are
 * plain functions over an `EntityManager` and need no module; this module hosts
 * the routes and their services. BranchScopeModule is global.
 */
@Module({
  imports: [ActivityLogModule, StorageModule],
  controllers: [ExpensesController],
  providers: [
    ExpensesService,
    ExpensePaymentsService,
    ExpenseQueryService,
    ExpenseCategoriesService,
    RecurringRulesService,
    RecurringExpenseGeneratorService,
  ],
  exports: [ExpenseQueryService, RecurringExpenseGeneratorService],
})
export class ExpensesModule {}
