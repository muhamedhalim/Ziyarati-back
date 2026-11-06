import { Module } from '@nestjs/common';

import { ConsultationSalesService } from './consultation-sales.service';

/**
 * Operational Sales ledger (value of consultations that have started).
 * Depends on the global `DataSource` only, so both the appointment domain
 * (writer) and the analytics domain (reader) can import it without a cycle.
 */
@Module({
  providers: [ConsultationSalesService],
  exports: [ConsultationSalesService],
})
export class ConsultationSalesModule {}
