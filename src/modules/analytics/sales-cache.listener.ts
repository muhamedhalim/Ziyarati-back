import { Injectable, Logger } from '@nestjs/common';
import { OnEvent } from '@nestjs/event-emitter';

import { APPOINTMENT_EVENT } from '../../events/appointment.events';
import { PAYMENT_EVENT } from '../../events/payment.events';
import { VISIT_PAYMENT_EVENT } from '../../events/visit-payment.events';
import { AnalyticsCacheService, CACHE_NS } from './analytics-cache.service';

/**
 * A SALE is recognised when a visit completes; COLLECTED money moves with
 * payments. Anything that adds a sale or adds/refunds a payment must drop the
 * clinic's cached dashboard/trend payloads — the new figure shows on the next
 * read instead of after the cache expires:
 *
 *  - `appointment.completed`    a visit completed → a sales-ledger row;
 *  - `visit.payment_collected`  a counter "Mark as paid" just committed;
 *  - `payment.succeeded`        an online booking payment was verified;
 *  - `payment.refunded`         a refund lowered what the clinic holds.
 *
 * All three are post-commit events, so analytics never reaches into the
 * appointment or payments domains. Never throws: a cache hiccup must not
 * affect the payment that triggered it — the entry simply expires on its TTL.
 */
@Injectable()
export class SalesCacheListener {
  private readonly logger = new Logger('SalesCacheListener');

  constructor(private readonly cache: AnalyticsCacheService) {}

  @OnEvent(APPOINTMENT_EVENT.COMPLETED)
  @OnEvent(VISIT_PAYMENT_EVENT.COLLECTED)
  @OnEvent(PAYMENT_EVENT.SUCCEEDED)
  @OnEvent(PAYMENT_EVENT.REFUNDED)
  async onSalesChanged(event: { tenantId: string }): Promise<void> {
    try {
      await this.cache.invalidate(event.tenantId, CACHE_NS.DASHBOARD);
    } catch (err) {
      this.logger.warn(
        `Could not invalidate the sales cache for tenant ${event.tenantId}: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
  }
}
