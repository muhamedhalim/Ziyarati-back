import { Injectable, Logger } from '@nestjs/common';
import { OnEvent } from '@nestjs/event-emitter';

import {
  APPOINTMENT_EVENT,
  AppointmentInProgressEvent,
} from '../../events/appointment.events';
import { AnalyticsCacheService, CACHE_NS } from './analytics-cache.service';

/**
 * A consultation just started, so a Sales row was just written: drop the
 * clinic's cached dashboard/trend payloads so the Sales Trend shows it on the
 * next read instead of after the cache expires.
 *
 * Driven by the post-commit `appointment.in_progress` event (the sale itself
 * is written in the status transaction, which has committed by then), so
 * analytics never reaches into the appointment domain. Never throws: a cache
 * hiccup must not affect the consultation that triggered it — the entry
 * simply expires on its own TTL.
 */
@Injectable()
export class SalesCacheListener {
  private readonly logger = new Logger('SalesCacheListener');

  constructor(private readonly cache: AnalyticsCacheService) {}

  @OnEvent(APPOINTMENT_EVENT.IN_PROGRESS)
  async onConsultationStarted(
    event: AppointmentInProgressEvent,
  ): Promise<void> {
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
