import { Injectable, Logger } from '@nestjs/common';
import { OnEvent } from '@nestjs/event-emitter';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';

import {
  APPOINTMENT_EVENT,
  AppointmentCompletedEvent,
} from '../../events/appointment.events';
import { TenantSetting } from '../../entities/SaaS-Core/TenantSetting';
import { NotificationTemplate } from '../../entities/Notifications/NotificationTemplate';

import { NotificationSchedulerService } from './notification-scheduler.service';
import {
  NOTIFICATION_CHANNEL,
  RECIPIENT_TYPE,
  REVIEW_REQUEST_TEMPLATE_TYPE,
} from './notification.constants';

/**
 * WhatsApp journey audit, gap 6 — a visit closed more than this long after it
 * was booked to end gets no review request. Visit end is a manual staff
 * action, so a visit forgotten and closed days later (e.g. from the pending
 * visits list, or a batch clean-up) would otherwise ask "how was your visit?"
 * days after it — several patients at once in a clean-up. Closing it later the
 * same day (end-of-day wrap-up) stays well inside the cutoff.
 */
export const REVIEW_REQUEST_LATE_COMPLETION_CUTOFF_MS = 24 * 60 * 60_000;

/**
 * Bridges `appointment.completed` to the post-visit review-request settings
 * (`TenantSetting.review_request_delay_minutes`) — a SEPARATE, dedicated path
 * from the generic `NotificationEventListener` (admin-authored
 * `NotificationRule` rows), because this one is driven by a fixed Booking &
 * Operations setting with a closed set of delays (30/60/120 min), not an
 * open-ended admin rule.
 *
 * For each delay the clinic selected, schedules ONE independent
 * `ScheduledNotification` anchored to `event.completedAt` (the actual end of
 * the consultation — never `created_at`), each with its own deterministic
 * `sourceRef` (`review-request:{appointmentId}:{minutes}`) so a duplicate
 * `appointment.completed` emission (replay, double transition attempt, a
 * crashed-then-retried listener) can never schedule — and therefore never
 * send — the same review request twice. `NotificationSchedulerService`
 * enforces this at the database level (partial-unique index on
 * `source_ref`), not just in this listener's own logic.
 *
 * No active delays, or no `review_request` WhatsApp template configured for
 * the tenant, means no review request is sent — never invented, never
 * defaulted. Errors scheduling one delay are logged and do not suppress the
 * others (same isolation policy as `NotificationEventListener.dispatch`).
 */
@Injectable()
export class ReviewRequestListener {
  private readonly logger = new Logger(ReviewRequestListener.name);

  constructor(
    @InjectRepository(TenantSetting)
    private readonly settings: Repository<TenantSetting>,
    @InjectRepository(NotificationTemplate)
    private readonly templates: Repository<NotificationTemplate>,
    private readonly scheduler: NotificationSchedulerService,
  ) {}

  @OnEvent(APPOINTMENT_EVENT.COMPLETED)
  async onAppointmentCompleted(
    event: AppointmentCompletedEvent,
  ): Promise<void> {
    const settings = await this.settings.findOne({
      where: { tenant: { id: event.tenantId } },
      select: { id: true, review_request_delay_minutes: true },
    });
    const delays = settings?.review_request_delay_minutes ?? [];
    if (delays.length === 0) return; // not configured — never invent a default

    const template = await this.templates.findOne({
      where: {
        tenant: { id: event.tenantId },
        type: REVIEW_REQUEST_TEMPLATE_TYPE,
        channel: NOTIFICATION_CHANNEL.WHATSAPP,
        is_active: true,
      },
    });
    if (!template) {
      this.logger.warn(
        `Tenant ${event.tenantId} has review-request delays configured but no active WhatsApp "${REVIEW_REQUEST_TEMPLATE_TYPE}" template — skipping appointment ${event.appointmentId}`,
      );
      return;
    }

    // The actual end of the consultation — set once, when the appointment
    // transitioned to COMPLETED. Falls back to "now" only for the (legacy)
    // case of an event emitted without it, never to `created_at`.
    const completedAt = event.completedAt ?? new Date();

    if (
      event.scheduledEndAt &&
      completedAt.getTime() - event.scheduledEndAt.getTime() >
        REVIEW_REQUEST_LATE_COMPLETION_CUTOFF_MS
    ) {
      this.logger.log(
        `Appointment ${event.appointmentId} was completed more than 24h after it was booked to end — no review request (tenant ${event.tenantId})`,
      );
      return;
    }

    for (const minutes of delays) {
      const scheduledAt = new Date(
        completedAt.getTime() + minutes * 60_000,
      ).toISOString();
      const sourceRef = `review-request:${event.appointmentId}:${minutes}`;
      try {
        await this.scheduler.schedule(
          event.tenantId,
          {
            templateId: template.id,
            appointmentId: event.appointmentId,
            recipientType: RECIPIENT_TYPE.CUSTOMER,
            recipientId: event.customerId,
            scheduledAt,
          },
          sourceRef,
        );
      } catch (err) {
        this.logger.error(
          `Failed to schedule ${minutes}m review request for appointment ${event.appointmentId}: ${(err as Error)?.message}`,
        );
      }
    }
  }
}
