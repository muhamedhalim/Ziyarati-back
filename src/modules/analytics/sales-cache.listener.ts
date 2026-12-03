import { Injectable, Logger } from '@nestjs/common';
import { OnEvent } from '@nestjs/event-emitter';

import { APPOINTMENT_EVENT } from '../../events/appointment.events';
import { PAYMENT_EVENT } from '../../events/payment.events';
import { REFUND_EVENT } from '../../events/refund.events';
import { VISIT_PAYMENT_EVENT } from '../../events/visit-payment.events';
import { AnalyticsCacheService, CACHE_NS } from './analytics-cache.service';

/**
 * Every cached figure derived from money: the dashboard/trend payloads, the
 * staff-performance report and the Financial tab.
 */
const MONEY_NAMESPACES = [
  CACHE_NS.DASHBOARD,
  CACHE_NS.STAFF,
  CACHE_NS.FINANCE,
] as const;

/**
 * A SALE is recognised when a visit completes; COLLECTED money moves with
 * payments. Anything that adds a sale or adds/refunds a payment must drop the
 * clinic's cached money figures — the new figure shows on the next read
 * instead of after the cache expires:
 *
 *  - `appointment.completed`    a visit completed → a sales-ledger row;
 *  - `visit.payment_collected`  a counter "Mark as paid" just committed;
 *  - `payment.succeeded`        an online booking payment was verified;
 *  - `payment.refunded`         a refund lowered what the clinic holds (webhook path);
 *  - `refund.recorded`          ANY refund completed — staff, reaper or webhook
 *                               (`RefundCompletionService.emitAfterCommit`).
 *
 * Audit 2026-12-03: only the dashboard namespace was dropped, and only on
 * `payment.refunded`, which staff-issued and reaper-recovered refunds never
 * emit — so after a refund from /app/payments the revenue trend, staff
 * performance and (for a clinic whose treasury is not tracked, or until the
 * worker wrote the capture's treasury movement) the Financial tab kept serving
 * the previous figures until the cache expired.
 *
 * All are post-commit events, so analytics never reaches into the appointment
 * or payments domains. Never throws: a cache hiccup must not affect the
 * payment that triggered it — the entry simply expires on its TTL.
 */
@Injectable()
export class SalesCacheListener {
  private readonly logger = new Logger('SalesCacheListener');

  constructor(private readonly cache: AnalyticsCacheService) {}

  @OnEvent(APPOINTMENT_EVENT.COMPLETED)
  @OnEvent(VISIT_PAYMENT_EVENT.COLLECTED)
  @OnEvent(PAYMENT_EVENT.SUCCEEDED)
  @OnEvent(PAYMENT_EVENT.REFUNDED)
  @OnEvent(REFUND_EVENT.RECORDED)
  async onSalesChanged(event: { tenantId: string }): Promise<void> {
    try {
      await Promise.all(
        MONEY_NAMESPACES.map((ns) => this.cache.invalidate(event.tenantId, ns)),
      );
    } catch (err) {
      this.logger.warn(
        `Could not invalidate the sales cache for tenant ${event.tenantId}: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
  }
}
