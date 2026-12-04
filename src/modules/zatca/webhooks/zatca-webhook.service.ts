import { Injectable, Logger } from '@nestjs/common';
import { DataSource, EntityManager } from 'typeorm';

import { AppError, ErrorCode } from '../../../common/errors';
import { ZatcaDocument } from '../../../entities/Zatca/ZatcaDocument';
import {
  ZatcaWebhookEvent,
  type ZatcaWebhookOutcome,
} from '../../../entities/Zatca/ZatcaWebhookEvent';
import { enqueueZatcaSubmit } from '../documents/zatca-document.hooks';
import { ZatcaMetricsService } from '../monitoring/zatca-metrics.service';
import type { ZatcaEnvironment } from '../wafeq/wafeq-zatca.types';
import { ZatcaConfig } from '../zatca.config';
import { checkSignature, type WebhookHeaders } from './webhook-signature';

/** States in which the provider may know something we do not. */
const FOLLOWED = ['SUBMITTED', 'ERROR', 'UNKNOWN'];
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface WebhookSubject {
  type: string | null;
  documentId: string | null;
  reference: string | null;
}

const text = (value: unknown, max: number): string | null =>
  typeof value === 'string' && value.length > 0 && value.length <= max
    ? value
    : null;

const object = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' ? (value as Record<string, unknown>) : {};

/**
 * Which document a delivery is about. The payload shape comes from an unlisted documentation page,
 * so the places it may name the document are all looked at; nothing else is read.
 */
export function subjectOf(payload: unknown): WebhookSubject {
  const root = object(payload);
  const data = object(root.data);
  const document = object(root.document ?? data.document ?? root.data);
  return {
    type: text(root.type ?? root.event_type ?? root.event, 80),
    documentId: text(document.id, 100),
    reference: UUID.test(String(document.reference ?? ''))
      ? String(document.reference)
      : null,
  };
}

/**
 * Provider deliveries (spec 021). A delivery is only a hint that a document is worth looking at:
 * its status is never taken from the body. The worker asks the provider, with the document's own
 * clinic, account and environment, so a forged, late or repeated delivery cannot change an answer.
 */
@Injectable()
export class ZatcaWebhookService {
  private readonly logger = new Logger('ZatcaWebhook');

  constructor(
    private readonly dataSource: DataSource,
    private readonly config: ZatcaConfig,
    private readonly metrics: ZatcaMetricsService,
  ) {}

  async receive(
    environment: ZatcaEnvironment,
    headers: WebhookHeaders,
    body: Buffer | undefined,
  ): Promise<void> {
    const failure = body
      ? checkSignature(this.config.webhookSecrets(environment), headers, body)
      : 'MISSING_HEADERS';
    if (failure) {
      this.metrics.webhook('rejected');
      this.logger.warn(
        `[zatca] ZATCA_WEBHOOK_REFUSED environment=${environment} why=${failure}`,
      );
      // One answer for every failure: nothing is learned by probing, nothing is stored.
      throw new AppError(ErrorCode.UNAUTHORIZED, {
        message: 'Invalid webhook signature',
      });
    }
    let payload: unknown;
    try {
      payload = JSON.parse(body!.toString('utf8'));
    } catch {
      throw new AppError(ErrorCode.BAD_REQUEST, {
        message: 'Webhook body is not JSON',
      });
    }
    const subject = subjectOf(payload);
    const outcome = await this.dataSource.transaction((manager) =>
      this.record(manager, environment, headers.id!, subject),
    );
    this.metrics.webhook(outcome ?? 'duplicate');
    if (outcome === 'UNKNOWN_DOCUMENT') {
      this.logger.error(
        `[zatca] ZATCA_WEBHOOK_UNKNOWN_DOCUMENT environment=${environment}`,
      );
    }
  }

  /** Null for a delivery already seen. */
  private async record(
    manager: EntityManager,
    environment: ZatcaEnvironment,
    eventId: string,
    subject: WebhookSubject,
  ): Promise<ZatcaWebhookOutcome | null> {
    const events = manager.getRepository(ZatcaWebhookEvent);
    const inserted = await events
      .createQueryBuilder()
      .insert()
      .values({
        environment,
        event_id: eventId,
        event_type: subject.type,
        wafeq_document_id: subject.documentId,
      })
      .orIgnore()
      .returning('id')
      .execute();
    const id = (inserted.raw as Array<{ id: string }>)[0]?.id;
    if (!id) return null;

    const documents = manager.getRepository(ZatcaDocument);
    const where = [
      ...(subject.documentId
        ? [{ environment, wafeq_document_id: subject.documentId }]
        : []),
      ...(subject.reference ? [{ environment, id: subject.reference }] : []),
    ];
    const document = where.length
      ? await documents.findOne({
          where,
          select: { id: true, tenantId: true, status: true },
        })
      : null;
    let outcome: ZatcaWebhookOutcome = 'UNKNOWN_DOCUMENT';
    if (document) {
      outcome = FOLLOWED.includes(document.status) ? 'REFRESH' : 'IGNORED';
      if (outcome === 'REFRESH') {
        await documents.update(
          {
            id: document.id,
            tenantId: document.tenantId,
            status: document.status,
          },
          { next_attempt_at: new Date() },
        );
        await enqueueZatcaSubmit(
          manager,
          document.tenantId,
          document.id,
          `webhook-${id}`,
        );
      }
    }
    await events.update({ id }, { outcome, document_id: document?.id ?? null });
    return outcome;
  }
}
