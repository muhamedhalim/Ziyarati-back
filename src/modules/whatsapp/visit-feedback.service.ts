import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';

import { ScheduledNotification } from '../../entities/Notifications/ScheduledNotification';
import {
  VisitFeedback,
  VisitFeedbackAnswer,
} from '../../entities/CRM/VisitFeedback';
import {
  RECIPIENT_TYPE,
  REVIEW_REQUEST_TEMPLATE_TYPE,
} from '../notifications/notification.constants';
import type { MetaWebhookMessage } from './webhooks/whatsapp-webhook.types';

/**
 * The library template's button texts (`care.entries.ts`,
 * `visit_feedback_request`), normalised. Anything else is OTHER, with the
 * tapped text kept.
 */
const KNOWN_ANSWERS: Record<string, VisitFeedbackAnswer> = {
  excellent: 'EXCELLENT',
  good: 'GOOD',
  'needs improvement': 'NEEDS_IMPROVEMENT',
  ممتازة: 'EXCELLENT',
  جيدة: 'GOOD',
  'تحتاج إلى تحسين': 'NEEDS_IMPROVEMENT',
};

const normalise = (text: string) =>
  text.trim().replace(/\s+/g, ' ').toLowerCase();

/** EXCELLENT / GOOD / NEEDS_IMPROVEMENT for the library's buttons, else OTHER. */
export function classifyFeedbackAnswer(text: string): VisitFeedbackAnswer {
  return KNOWN_ANSWERS[normalise(text)] ?? 'OTHER';
}

/**
 * WhatsApp journey audit, gap 8 — a quick-reply tap on a post-visit review
 * request used to reach the AI as an ordinary chat message ("Excellent"), so
 * the assistant answered it and nothing recorded the answer.
 *
 * Recognised ONLY by what Meta tells us, never by the words alone: a `button`
 * message whose `context.id` is the wamid of a message WE sent from a
 * `review_request` notification template, to THIS patient. Anything else —
 * a typed "excellent", a button on another template, a reply to someone else's
 * message — is left to the normal flow.
 */
@Injectable()
export class VisitFeedbackService {
  private readonly logger = new Logger(VisitFeedbackService.name);

  constructor(
    @InjectRepository(ScheduledNotification)
    private readonly scheduled: Repository<ScheduledNotification>,
    @InjectRepository(VisitFeedback)
    private readonly feedback: Repository<VisitFeedback>,
  ) {}

  /**
   * Records the answer and returns true when `message` is this patient's tap
   * on one of their review-request messages; false (nothing written) otherwise.
   */
  async recordIfFeedbackReply(
    tenantId: string,
    message: MetaWebhookMessage,
    customerId: string | null | undefined,
  ): Promise<boolean> {
    if (message.type !== 'button' || !customerId) return false;
    const repliedTo = message.context?.id;
    const text = (message.button?.text ?? message.button?.payload)?.trim();
    if (!repliedTo || !text) return false;

    const sent = await this.scheduled.findOne({
      where: { provider_ref: repliedTo, tenant: { id: tenantId } },
      relations: { template: true, appointment: true },
    });
    if (
      !sent?.appointment ||
      sent.template?.type !== REVIEW_REQUEST_TEMPLATE_TYPE ||
      sent.recipient_type !== RECIPIENT_TYPE.CUSTOMER ||
      sent.recipient_id !== customerId
    ) {
      return false;
    }

    const answer = classifyFeedbackAnswer(text);
    await this.feedback.upsert(
      {
        tenant_id: tenantId,
        appointment_id: sent.appointment.id,
        customer_id: customerId,
        scheduled_notification_id: sent.id,
        answer,
        answer_text: text.slice(0, 100),
        wa_message_id: message.id ?? null,
      },
      { conflictPaths: ['tenant_id', 'appointment_id'] },
    );
    this.logger.log(
      `Visit feedback ${answer} recorded for appointment ${sent.appointment.id} (tenant=${tenantId})`,
    );
    return true;
  }
}
