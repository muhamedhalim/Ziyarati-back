import { Logger } from '@nestjs/common';

import { LOG_EVENT } from '../../common/logging/log-events';
import type { MetricsService } from '../../metrics/metrics.service';

/** Closed set - a metric label must never carry an id. */
export type UncertainSendFlow =
  | 'campaign'
  | 'template'
  | 'workflow'
  | 'staff_reply';

/**
 * One place that records "Meta may or may not have delivered this" [IDM-01..14].
 * Meta has no send-idempotency key, so these outcomes are never auto-resent; the
 * log event + counter are how an operator learns they exist. Identifiers only:
 * never a phone number, message body or provider payload.
 */
export function reportSendUncertain(
  logger: Logger,
  metrics: Pick<MetricsService, 'recordOutcomeUnknown'> | undefined,
  flow: UncertainSendFlow,
  ids: { tenantId?: string | null; recordId?: string | null; reason?: string },
): void {
  try {
    metrics?.recordOutcomeUnknown('meta', flow);
    logger.warn({
      event: LOG_EVENT.WHATSAPP_SEND_UNCERTAIN,
      message: `[${flow}] WhatsApp send outcome unknown - not resent`,
      flow,
      tenant_id: ids.tenantId ?? undefined,
      record_id: ids.recordId ?? undefined,
    });
  } catch {
    // Telemetry must never change a send outcome.
  }
}
