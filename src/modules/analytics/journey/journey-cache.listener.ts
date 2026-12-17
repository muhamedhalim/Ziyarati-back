import { Injectable, Logger } from '@nestjs/common';
import { OnEvent } from '@nestjs/event-emitter';

import { APPOINTMENT_EVENT } from '../../../events/appointment.events';
import { QUEUE_EVENT } from '../../../events/queue.events';
import { AnalyticsCacheService, CACHE_NS } from '../analytics-cache.service';

/**
 * Keeps the Patient Journey figures current. The journey aggregate is built
 * from appointments, their status log and their queue entries, so every
 * change to any of them must drop it — otherwise a check-in, a consultation
 * start or a no-show only showed up after the cache TTL ran out.
 *
 * Previously the aggregate lived in the `dashboard` namespace, which is only
 * dropped on `appointment.completed` and payment events: a check-in or a
 * "Start consultation" (the two events that move the waiting-time figures)
 * dropped nothing. It now has its own namespace, so these frequent events do
 * not also throw away the money dashboards.
 *
 * Post-commit events only; never throws — a cache hiccup must not affect the
 * action that triggered it (the entry then simply expires on its TTL).
 */
@Injectable()
export class JourneyCacheListener {
  private readonly logger = new Logger('JourneyCacheListener');

  constructor(private readonly cache: AnalyticsCacheService) {}

  @OnEvent(APPOINTMENT_EVENT.CREATED)
  @OnEvent(APPOINTMENT_EVENT.CONFIRMED)
  @OnEvent(APPOINTMENT_EVENT.CANCELLED)
  @OnEvent(APPOINTMENT_EVENT.COMPLETED)
  @OnEvent(APPOINTMENT_EVENT.RESCHEDULED)
  @OnEvent(APPOINTMENT_EVENT.NO_SHOW)
  @OnEvent(APPOINTMENT_EVENT.IN_PROGRESS)
  @OnEvent(APPOINTMENT_EVENT.UPDATED)
  @OnEvent(QUEUE_EVENT.ENTRY_CHANGED)
  async onJourneyChanged(event: { tenantId: string }): Promise<void> {
    try {
      await this.cache.invalidate(event.tenantId, CACHE_NS.JOURNEY);
    } catch (err) {
      this.logger.warn(
        `Could not invalidate the journey cache for tenant ${event.tenantId}: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
  }
}
