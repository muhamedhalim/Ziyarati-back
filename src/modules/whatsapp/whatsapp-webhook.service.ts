import { Injectable, Logger, Optional } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { InjectRepository } from '@nestjs/typeorm';
import {
  Between,
  FindOptionsWhere,
  IsNull,
  LessThan,
  MoreThanOrEqual,
  Repository,
} from 'typeorm';

import { WhatsappWebhook } from '../../entities/WhatsApp/WhatsappWebhook';
import { WhatsappAccount } from '../../entities/WhatsApp/WhatsappAccount';
import { Message } from '../../entities/Conversations/Message';
import { Tenant } from '../../entities/SaaS-Core/Tenant';
import { AppError, ErrorCode } from '../../common/errors';

import { NotificationDeliveryService } from '../notifications/notification-delivery.service';
import {
  DELIVERY_STATUS,
  DeliveryStatus,
} from '../notifications/notification.constants';
import { RecipientDeliveryService } from '../campaigns/recipient-delivery.service';
import { RecipientDelivery } from '../../entities/enums';
import { MessageStatusService } from '../conversations/message-status.service';
import { WhatsappInboundAiService } from './whatsapp-inbound-ai.service';
import { WebhookSignatureVerifier } from './webhooks/webhook-signature.verifier';
import { MetaConfig } from './meta/meta.config';
import { QueueService } from '../../queue/queue.service';
import { TenantContextService } from '../../core/tenant-context/tenant-context.service';
import { MetricsService } from '../../metrics/metrics.service';
import type {
  WhatsappWebhookBody,
  MetaWebhookEntry,
} from './webhooks/whatsapp-webhook.types';
import { contentHashKey } from './webhooks/coexistence-webhook.adapter';
import { WhatsappCoexistenceEchoService } from './meta/whatsapp-coexistence-echo.service';
import {
  WhatsappTemplateSyncService,
  TemplateWebhookEvent,
} from './meta/whatsapp-template-sync.service';
import {
  AccountUpdateEvent,
  WhatsappAccountUpdateService,
} from './meta/whatsapp-account-update.service';
import { CreateWhatsappWebhookDto } from './dto/create-whatsapp-webhook.dto';
import { UpdateWhatsappWebhookDto } from './dto/update-whatsapp-webhook.dto';
import { WhatsappWebhookFilterDto } from './dto/whatsapp-webhook-filter.dto';
import {
  verifyTimestamp,
  type TimestampVerdict,
} from '../integration-platform/inbound/inbound-signature';
import { WEBHOOK_SIGNATURE_SCHEME } from '../integration-platform/integration-platform.constants';
import { COEXISTENCE_SYNC_STATUS } from './whatsapp.constants';
import { parsePlatformInstant } from '../scheduling/timezone.util';

const PG_UNIQUE_VIOLATION = '23505';

/** How long a delivery report for a not-yet-known wamid is retried (job age, not a DB timestamp). */
export const STATUS_LINK_GRACE_MS = 30_000;
export const STATUS_LINK_RETRY_MS = 5_000;

/**
 * Prefix of the idempotency key of every event created through the
 * AUTHENTICATED admin API (`POST /whatsapp/webhooks`) rather than received,
 * signed, from Meta. Such a row is a diagnostic note: it is stored as already
 * processed, can never be re-queued, and the worker refuses it. Without this a
 * clinic manager could write a `message_status` "read" or a template "APPROVED"
 * event themselves, retry it, and have the worker apply it as if Meta had sent
 * it (and the delivery lookup was by global `wamid`, so even across tenants).
 * Keys derived from Meta payloads (`status:` / `message:` / `tpl:` / `echo:` /
 * content hashes) never start with it.
 */
export const MANUAL_WEBHOOK_KEY_PREFIX = 'manual:';

function isManualEvent(row: Pick<WhatsappWebhook, 'idempotency_key'>): boolean {
  return !!row.idempotency_key?.startsWith(MANUAL_WEBHOOK_KEY_PREFIX);
}

/**
 * Change fields that describe a TEMPLATE rather than a message. Their payload
 * has no `metadata.phone_number_id` and no message/status `timestamp`; they are
 * identified by the WABA (`entry.id`) and the template id, and dated by
 * `entry.time` (Unix seconds, inside the signed body).
 */
const TEMPLATE_WEBHOOK_FIELDS = new Set([
  'message_template_status_update',
  'template_category_update',
  'message_template_quality_update',
  'message_template_components_update',
]);

/**
 * WABA-level Meta events (restrictions, violations, ban state). Like template
 * events they carry no message timestamp: their signed time is `entry.time`,
 * and their WABA is `entry.id`.
 */
const ACCOUNT_WEBHOOK_FIELDS = new Set(['account_update']);

const textOf = (v: unknown): string | undefined =>
  typeof v === 'string' && v.trim() ? v : undefined;

/**
 * ZT-H02 — Meta webhook replay-freshness tolerance.
 *
 * Sourced from Meta's own documentation, not intuition (spec edge case: "a
 * webhook freshness window sized by intuition"): "If a webhook request to
 * your endpoint receives an HTTP status code other than 200, or if the
 * webhook cannot be delivered for another reason, Meta retries delivery
 * with decreasing frequency until the request succeeds, for up to 7 days."
 * (Meta for Developers, WhatsApp Cloud API — Set up webhooks guide,
 * https://developers.facebook.com/docs/whatsapp/cloud-api/guides/set-up-webhooks/,
 * verified 2026-08-12). The tolerance MUST be at least this wide or a
 * legitimate late retry would be rejected as stale — a narrower,
 * intuition-sized window (minutes) would silently break real Meta
 * redelivery during an incident, exactly the failure mode the freshness
 * window must not create.
 */
const META_WEBHOOK_FRESHNESS_TOLERANCE_SECONDS = 7 * 24 * 60 * 60; // 604800 — 7 days

/**
 * WhatsApp inbound webhook events.
 *
 * Schema note: `whatsapp_webhooks` is an EVENT LOG (event_type, payload,
 * processed, idempotency_key) — there is no URL/secret column, so the verify
 * token & signing secret come from configuration (see WebhookSignatureVerifier),
 * not the DB.
 *
 * Tenant isolation: management reads filter `tenant: { id: tenantId }`. Ingestion
 * is public (the provider calls it) and resolves the tenant from the payload's
 * `phone_number_id` → account — never from a client-supplied tenantId.
 */
@Injectable()
export class WhatsappWebhookService {
  private readonly logger = new Logger('WhatsappWebhookService');

  constructor(
    @InjectRepository(WhatsappWebhook)
    private readonly webhooks: Repository<WhatsappWebhook>,
    @InjectRepository(WhatsappAccount)
    private readonly accounts: Repository<WhatsappAccount>,
    @InjectRepository(Message)
    private readonly messages: Repository<Message>,
    private readonly verifier: WebhookSignatureVerifier,
    private readonly meta: MetaConfig,
    private readonly notifDelivery: NotificationDeliveryService,
    private readonly recipientDelivery: RecipientDeliveryService,
    private readonly messageStatus: MessageStatusService,
    private readonly inboundAi: WhatsappInboundAiService,
    private readonly coexistenceEcho: WhatsappCoexistenceEchoService,
    private readonly queue: QueueService,
    private readonly ctx: TenantContextService,
    // Optional: a missing counter must never cost an inbound event.
    @Optional() private readonly metrics?: MetricsService,
    // Optional + last so existing direct constructions keep working; Nest
    // always injects it (same module).
    @Optional() private readonly templateSync?: WhatsappTemplateSyncService,
    @Optional()
    private readonly accountUpdates?: WhatsappAccountUpdateService,
  ) {}

  /** GET verification handshake — returns the challenge to echo, or null. */
  resolveChallenge(
    mode?: string,
    verifyToken?: string,
    challenge?: string,
  ): string | null {
    return this.verifier.resolveChallenge(
      mode,
      verifyToken,
      challenge,
      this.meta.webhookVerifyToken,
    );
  }

  /**
   * Public ingestion (called by Meta). Does the MINIMUM required to accept the
   * event safely, then hands off:
   *  1. Verify the `X-Hub-Signature-256` over the EXACT raw bytes (Buffer) — the
   *     parsed body is NEVER used for the signature.
   *  2. Derive the event type (messages / message_status) and an idempotency key
   *     (the WhatsApp `wamid`) from the Meta payload — falling back to the legacy
   *     wrapper fields for backward compatibility.
   *  3. De-duplicate redelivered events on the idempotency key.
   *  4. Resolve the tenant from the payload (`phone_number_id` → account) — never
   *     trusted from the request.
   *  5. Persist the raw payload (`processed = false`).
   *  6. Enqueue processing and return immediately.
   *
   * Nothing is processed inline. Meta requires a fast 200 and retries the event
   * if we are slow — doing AI turns or media downloads here would both risk that
   * timeout and lose work on a crash (the old fire-and-forget `void` call had no
   * retry and no record of having failed). The persisted row + queue job give
   * durability, retries and back-pressure instead.
   */
  async ingest(
    body: WhatsappWebhookBody,
    rawBody: Buffer | undefined,
    signatureHeader?: string,
  ): Promise<{
    accepted: boolean;
    id?: string;
    deduplicated?: boolean;
    /** Signed units acknowledged but not stored: outside the freshness window. */
    skipped?: number;
  }> {
    if (!this.verifier.verify(signatureHeader, rawBody)) {
      throw new AppError(ErrorCode.UNAUTHORIZED, {
        message: 'Invalid webhook signature',
      });
    }

    // One stored event per (entry, change). Meta may batch several into one
    // POST — different WABAs (so different clinics) or several change fields —
    // and an event row carries ONE tenant and is processed as ONE change, so a
    // batch must be split here, where each unit's tenant is resolved from its
    // OWN `phone_number_id`. A single-unit body (today's normal traffic, and the
    // legacy `{ payload }` wrapper) is stored exactly as before.
    const units = this.splitIntoUnits(body);
    const results: { id: string; deduplicated: boolean }[] = [];
    let skipped = 0;
    for (const unit of units) {
      // ZT-H02 — anti-replay freshness, per UNIT, after the signature (the
      // outer gate) and before the dedup lookup. See `eventFreshness`.
      const verdict = this.eventFreshness(unit);
      if (verdict !== 'ok') {
        skipped += 1;
        this.reportNotProcessed(unit, verdict);
        continue;
      }
      results.push(await this.persistUnit(unit));
    }
    if (results.length === 0) return { accepted: false, skipped };
    return {
      accepted: true,
      id: results[0].id,
      ...(results.every((r) => r.deduplicated) ? { deduplicated: true } : {}),
      ...(skipped > 0 ? { skipped } : {}),
    };
  }

  /**
   * A signed unit the freshness rule will not let in: acknowledged (200) and
   * never stored or processed. One structured line per unit, ids and ages only
   * — never message content or a phone number.
   */
  private reportNotProcessed(
    unit: WhatsappWebhookBody,
    verdict: Exclude<TimestampVerdict, 'ok'>,
  ): void {
    this.metrics?.recordWhatsappInboundEvent('not_fresh');
    const presented = Number(this.extractEventTimestamp(unit));
    const ageSeconds = Number.isFinite(presented)
      ? Math.floor(Date.now() / 1000) - Math.floor(presented)
      : undefined;
    this.logger.warn(
      `[cid=${this.ctx.getCorrelationId() ?? '-'}] WHATSAPP_WEBHOOK_UNIT_NOT_PROCESSED ` +
        `verdict=${verdict} field=${this.unitField(unit) ?? '-'} ` +
        `ageSeconds=${ageSeconds ?? '-'} — acknowledged so Meta stops retrying; not stored`,
    );
  }

  /** The change `field` of a single-unit body (`messages`, `history`, …), if any. */
  private unitField(unit: WhatsappWebhookBody): string | undefined {
    const field = unit?.entry?.[0]?.changes?.[0]?.field;
    return typeof field === 'string' ? field.slice(0, 64) : undefined;
  }

  /**
   * The bodies to store for one POST. The legacy wrapper and anything with fewer
   * than two changes stay a single unit holding the ORIGINAL body (same payload,
   * same idempotency key as before). A batch becomes one single-change body per
   * (entry, change), keeping the entry's own `id` so nothing else about the
   * payload is rewritten. No cap is applied: the body-size limit already bounds a
   * batch, and dropping a unit would drop a patient's message.
   */
  private splitIntoUnits(body: WhatsappWebhookBody): WhatsappWebhookBody[] {
    if (body?.payload || body?.eventType || body?.idempotencyKey) return [body];
    const units: WhatsappWebhookBody[] = [];
    for (const entry of body?.entry ?? []) {
      for (const change of entry?.changes ?? []) {
        units.push({
          ...(body.object !== undefined ? { object: body.object } : {}),
          entry: [{ ...entry, changes: [change] }],
        });
      }
    }
    return units.length > 1 ? units : [body];
  }

  /**
   * Dedupe → resolve tenant → persist → enqueue, for ONE unit. Exactly the
   * steps `ingest` has always run for a body, now applied per unit.
   */
  private async persistUnit(
    body: WhatsappWebhookBody,
  ): Promise<{ id: string; deduplicated: boolean }> {
    // Accept both the Meta-native body and the legacy `{ payload }` wrapper.
    const payload: Record<string, unknown> =
      body?.payload ?? (body as unknown as Record<string, unknown>);
    const eventType = body?.eventType ?? this.deriveEventType(body);
    const idempotencyKey =
      body?.idempotencyKey ?? this.deriveIdempotencyKey(body);

    if (idempotencyKey) {
      const existing = await this.webhooks.findOne({
        where: { idempotency_key: idempotencyKey },
      });
      if (existing) {
        this.metrics?.recordWhatsappInboundEvent('deduplicated');
        return { id: existing.id, deduplicated: true };
      }
    }

    const tenant = await this.resolveTenantFromPayload(payload);
    const row = this.webhooks.create({
      tenant: tenant ? ({ id: tenant } as Tenant) : undefined,
      event_type: eventType,
      payload,
      idempotency_key: idempotencyKey,
      processed: false,
    });

    let saved: WhatsappWebhook;
    try {
      saved = await this.webhooks.save(row);
    } catch (err) {
      // The `findOne` check above is a fast-path only — it cannot see a
      // concurrent redelivery still mid-insert. `UQ_whatsapp_webhook_idempotency_key`
      // is what actually serializes that race; a 23505 here means another
      // request just won it, so this is a duplicate, not a failure.
      if (
        idempotencyKey &&
        (err as { code?: string })?.code === PG_UNIQUE_VIOLATION
      ) {
        const existing = await this.webhooks.findOne({
          where: { idempotency_key: idempotencyKey },
        });
        if (existing) {
          this.metrics?.recordWhatsappInboundEvent('deduplicated');
          return { id: existing.id, deduplicated: true };
        }
      }
      throw err;
    }

    this.metrics?.recordWhatsappInboundEvent(tenant ? 'accepted' : 'no_tenant');
    await this.enqueueProcessing(saved.id, tenant);
    return { id: saved.id, deduplicated: false };
  }

  /**
   * Hand the persisted event to the worker.
   *
   * Enqueue failure is logged, NOT thrown: the event is already durably stored,
   * so failing the request would make Meta redeliver something we already have.
   * The row stays `processed = false` and can be re-queued via `retry`.
   */
  private async enqueueProcessing(
    webhookEventId: string,
    tenantId: string | undefined,
  ): Promise<void> {
    try {
      // correlationId is auto-stamped from the current context by
      // QueueService if omitted — no need to pass it explicitly here.
      await this.queue.enqueueWhatsappWebhook({
        webhookEventId,
        tenantId: tenantId ?? null,
      });
    } catch (err) {
      this.logger.error(
        `[cid=${this.ctx.getCorrelationId() ?? '-'}] Failed to enqueue webhook event ${webhookEventId} (stored, unprocessed): ${(err as Error)?.message}`,
      );
    }
  }

  /**
   * Extract Meta statuses and forward each to THREE delivery axes that key
   * off `provider_ref`/`wamid`:
   *  - NotificationDeliveryService (`notification_logs` — template sends via
   *    WhatsappTemplateController/ExecutionService);
   *  - RecipientDeliveryService (`campaign_recipients` — campaign sends);
   *  - the unified conversation timeline (`messages.wa_message_id` — agent
   *    and bot replies, FND-023).
   * A given `wamid` only ever matches rows in ONE of the three tables, so
   * calling all three unconditionally is safe: the non-matching ones are a
   * cheap, harmless no-op. Without the second call campaign delivery/read
   * counters never move past `sent`; without the third, an agent's or bot's
   * reply never shows delivered/read ticks in the conversation UI, no matter
   * how many Meta status events arrive — both were real gaps this closes.
   */
  private async applyDeliveryStatuses(
    body: WhatsappWebhookBody,
    tenantId: string,
  ): Promise<{ unlinked: number }> {
    let unlinked = 0;
    const value = this.firstChangeValue(body);
    const statuses = (value?.statuses ?? []) as Array<{
      id?: string;
      status?: string;
      errors?: Array<{ code?: number; title?: string }>;
    }>;
    for (const st of statuses) {
      if (!st?.id) continue;
      const notifEvent = this.mapDeliveryStatus(st.status);
      let linked = false;
      if (notifEvent) {
        // Scoped to THIS event's tenant: a status can only move a row of the
        // clinic whose number Meta delivered it for. Meta's own reason for an
        // asynchronous failure (e.g. 131026 undeliverable) is kept — before,
        // only "FAILED" survived and nobody could tell why.
        const r = await this.notifDelivery.recordDelivery(st.id, notifEvent, {
          tenantId,
          errorCode: st.errors?.[0]?.code,
          errorTitle: st.errors?.[0]?.title,
        });
        linked ||= !!r?.updated || r?.reason === 'no-forward-transition';
      }

      const recipientEvent = this.mapRecipientDelivery(st.status);
      if (recipientEvent) {
        // FND-004 — tenantId is THIS webhook event's own resolved tenant
        // (event.tenant.id, above), never client input.
        const r = await this.recipientDelivery.recordDelivery({
          providerRef: st.id,
          event: recipientEvent,
          tenantId,
        });
        linked ||=
          !!r?.updated ||
          r?.reason === 'no-forward-transition' ||
          r?.reason === 'already-bounced-or-delivered';
      }

      linked ||= await this.applyMessageTimelineStatus(
        tenantId,
        st.id,
        st.status,
      );
      // IDM-11: a delivered / read / failed report for a wamid no table knows YET
      // (our post-send write has not landed) must not be lost.
      if (!linked && st.status !== 'sent') unlinked += 1;
    }
    return { unlinked };
  }

  /**
   * FND-023 — the conversation-timeline axis. `sent` is not forwarded: the
   * initial SENT status log is already written at message-creation time
   * (ConversationExecutionService), before any provider callback can arrive.
   * `MessageStatusService`'s own forward-only transition guard makes an
   * out-of-order or duplicate webhook (at-least-once delivery) safe to call
   * unconditionally here too.
   */
  private async applyMessageTimelineStatus(
    tenantId: string,
    waMessageId: string,
    status?: string,
  ): Promise<boolean> {
    if (status !== 'delivered' && status !== 'read' && status !== 'failed')
      return false;

    const message = await this.messages.findOne({
      where: { tenant: { id: tenantId }, wa_message_id: waMessageId },
    });
    if (!message) return false;

    if (status === 'delivered')
      await this.messageStatus.markDelivered(tenantId, message.id);
    else if (status === 'read')
      await this.messageStatus.markRead(tenantId, message.id);
    else await this.messageStatus.markFailed(tenantId, message.id);
    return true;
  }

  private mapDeliveryStatus(status?: string): DeliveryStatus | null {
    switch (status) {
      case 'sent':
        return DELIVERY_STATUS.ACCEPTED;
      case 'delivered':
        return DELIVERY_STATUS.DELIVERED;
      case 'read':
        return DELIVERY_STATUS.READ;
      case 'failed':
        return DELIVERY_STATUS.FAILED;
      default:
        return null;
    }
  }

  /** Meta's status string -> the campaign recipient's delivery axis (see RecipientDeliveryService). */
  private mapRecipientDelivery(status?: string): RecipientDelivery | null {
    switch (status) {
      case 'sent':
        return RecipientDelivery.ACCEPTED;
      case 'delivered':
        return RecipientDelivery.DELIVERED;
      case 'read':
        return RecipientDelivery.READ;
      case 'failed':
        // A carrier-reported failure after the send succeeded — a hard
        // bounce, not a dispatch failure (that's `processing`, owned by the
        // worker). Terminal; see RecipientDeliveryService.
        return RecipientDelivery.BOUNCED;
      default:
        return null;
    }
  }

  /**
   * Authenticated manual create of a webhook log entry — a DIAGNOSTIC NOTE only.
   * Stored already processed under a `manual:` key and never handed to the
   * worker (see MANUAL_WEBHOOK_KEY_PREFIX): only a payload Meta signed may
   * change delivery or template state.
   */
  create(
    tenantId: string,
    dto: CreateWhatsappWebhookDto,
  ): Promise<WhatsappWebhook> {
    const row = this.webhooks.create({
      tenant: { id: tenantId } as Tenant,
      event_type: dto.eventType,
      payload: dto.payload,
      idempotency_key: `${MANUAL_WEBHOOK_KEY_PREFIX}${dto.idempotencyKey ?? randomUUID()}`,
      processed: true,
    });
    return this.webhooks.save(row);
  }

  async findAll(tenantId: string, filter: WhatsappWebhookFilterDto) {
    const where: FindOptionsWhere<WhatsappWebhook> = {
      tenant: { id: tenantId },
    };
    if (filter.eventType) where.event_type = filter.eventType;
    if (filter.processed !== undefined)
      where.processed = filter.processed === 'true';
    if (filter.from && filter.to) {
      where.created_at = Between(
        parsePlatformInstant(filter.from),
        parsePlatformInstant(filter.to),
      );
    } else if (filter.from) {
      where.created_at = MoreThanOrEqual(parsePlatformInstant(filter.from));
    } else if (filter.to) {
      where.created_at = LessThan(parsePlatformInstant(filter.to));
    }

    const [data, total] = await this.webhooks.findAndCount({
      where,
      order: { created_at: 'DESC' },
      skip: (filter.page - 1) * filter.limit,
      take: filter.limit,
    });
    return { data, total, page: filter.page, limit: filter.limit };
  }

  async findOne(tenantId: string, id: string): Promise<WhatsappWebhook> {
    const row = await this.webhooks.findOne({
      where: { id, tenant: { id: tenantId } },
    });
    if (!row) {
      throw new AppError(ErrorCode.NOT_FOUND, {
        message: 'Webhook event not found',
      });
    }
    return row;
  }

  async update(
    tenantId: string,
    id: string,
    dto: UpdateWhatsappWebhookDto,
  ): Promise<WhatsappWebhook> {
    const row = await this.findOne(tenantId, id);
    // What Meta signed is evidence, not a draft: rewriting the payload, type or
    // key of a stored event and then retrying it would replay content Meta never
    // sent. Only the `processed` flag stays editable (`retry` re-reads the
    // original signed payload).
    if (
      dto.eventType !== undefined ||
      dto.payload !== undefined ||
      dto.idempotencyKey !== undefined
    ) {
      throw new AppError(ErrorCode.UNPROCESSABLE_ENTITY, {
        message:
          'A stored webhook event is immutable; only its processed flag can be changed.',
        publicContext: { reason: 'WEBHOOK_EVENT_IMMUTABLE' },
      });
    }
    if (dto.processed !== undefined) {
      if (dto.processed === false && isManualEvent(row)) {
        throw new AppError(ErrorCode.UNPROCESSABLE_ENTITY, {
          message: 'A manually created event can never be processed.',
          publicContext: { reason: 'MANUAL_WEBHOOK_EVENT' },
        });
      }
      row.processed = dto.processed;
    }
    return this.webhooks.save(row);
  }

  /**
   * Re-queues a webhook event for processing: marks it unprocessed and enqueues
   * a real job. (Before the worker existed this only flipped the flag, and
   * nothing ever consumed it — the "retry" silently did nothing.)
   *
   * The queue de-dupes on the event id, so a burst of retry clicks collapses
   * onto one job rather than replaying a patient's message repeatedly.
   */
  async retry(tenantId: string, id: string): Promise<WhatsappWebhook> {
    const row = await this.findOne(tenantId, id);
    if (isManualEvent(row)) {
      throw new AppError(ErrorCode.UNPROCESSABLE_ENTITY, {
        message:
          'Only events received from Meta can be retried; a manually created event is a note.',
        publicContext: { reason: 'MANUAL_WEBHOOK_EVENT' },
      });
    }
    row.processed = false;
    const saved = await this.webhooks.save(row);
    await this.queue.retryWhatsappWebhook({ webhookEventId: id, tenantId });
    return saved;
  }

  /**
   * WORKER ENTRY POINT: process one stored event.
   *
   * Loaded by id rather than trusting the job payload, so the row remains the
   * source of truth and a replayed job can't smuggle different content.
   * Idempotent: an already-processed event is skipped, and the underlying
   * handlers are themselves idempotent (delivery status is forward-only; the AI
   * turn is keyed on the wamid).
   */
  async processEvent(
    webhookEventId: string,
    opts: { jobAgeMs?: number } = {},
  ): Promise<{ processed: boolean; reason?: string; retryAfterMs?: number }> {
    const event = await this.webhooks.findOne({
      where: { id: webhookEventId },
      relations: { tenant: true },
    });
    if (!event) return { processed: false, reason: 'event-missing' };
    if (event.processed)
      return { processed: false, reason: 'already-processed' };
    // Defence in depth: whatever path queued it, an event that did not arrive
    // signed from Meta never changes delivery, template or conversation state.
    if (isManualEvent(event)) {
      await this.markProcessed(event.id);
      return { processed: false, reason: 'manual-event' };
    }

    const tenantId = event.tenant?.id;
    if (!tenantId) {
      // Unresolvable events are kept for diagnostics but must never be guessed
      // at — without a tenant there is no safe place to put the message.
      await this.markProcessed(event.id);
      return { processed: false, reason: 'no-tenant' };
    }

    const body = event.payload as WhatsappWebhookBody;

    switch (event.event_type) {
      case 'message_status': {
        const { unlinked } = await this.applyDeliveryStatuses(body, tenantId);
        // IDM-11: Meta can report delivered / read before our send path has
        // stored the wamid. For a short grace period the event is NOT marked
        // processed; the worker re-runs it (every handler is forward-only).
        if (
          unlinked > 0 &&
          opts.jobAgeMs !== undefined &&
          opts.jobAgeMs < STATUS_LINK_GRACE_MS
        ) {
          return {
            processed: false,
            reason: 'status-not-linked',
            retryAfterMs: STATUS_LINK_RETRY_MS,
          };
        }
        break;
      }
      case 'messages': {
        const value = this.firstChangeValue(body);
        if (value) await this.inboundAi.handleInboundValue(tenantId, value);
        break;
      }
      case 'smb_message_echoes': {
        const value = this.firstChangeValue(body);
        if (value) await this.coexistenceEcho.handleEchoes(tenantId, value);
        break;
      }
      case 'message_template_status_update':
      case 'template_category_update':
      case 'message_template_quality_update':
      case 'message_template_components_update':
        await this.applyTemplateEvent(body);
        break;
      case 'account_update': {
        const ev = this.accountEventFromBody(body);
        if (ev && this.accountUpdates) {
          const outcome = await this.accountUpdates.apply(tenantId, ev);
          this.logger.debug(
            `[cid=${this.ctx.getCorrelationId() ?? '-'}] account_update ${ev.event ?? '-'} → ${
              outcome.applied ? `applied(${outcome.rows})` : outcome.reason
            }`,
          );
        }
        break;
      }
      case 'smb_app_state_sync':
        await this.confirmCoexistenceSync(
          tenantId,
          body,
          'coexistence_state_sync_status',
          'coexistence_state_sync_at',
        );
        break;
      case 'history':
        await this.confirmCoexistenceSync(
          tenantId,
          body,
          'coexistence_history_sync_status',
          'coexistence_history_sync_at',
        );
        break;
      default:
        this.logger.debug(
          `[cid=${this.ctx.getCorrelationId() ?? '-'}] Webhook event ${event.id} has no handler for "${event.event_type}"`,
        );
    }

    await this.markProcessed(event.id);
    return { processed: true };
  }

  /** Guarded so a concurrent duplicate job can't double-count the transition. */
  private async markProcessed(id: string): Promise<void> {
    await this.webhooks.update({ id, processed: false }, { processed: true });
  }

  /**
   * Coexistence: an inbound `smb_app_state_sync`/`history` webhook is Meta's
   * CONFIRMATION that a sync this platform triggered (`WhatsappCoexistenceSyncService`)
   * actually completed — the outbound POST accepting the request is not the
   * same fact. Resolves the account the SAME trusted way every inbound event
   * does (`metadata.phone_number_id` → live account, tenant-scoped), then
   * advances the status ONLY from IN_PROGRESS to COMPLETED.
   *
   * That guard is what makes a redelivered/duplicate confirmation webhook a
   * safe no-op: a status already COMPLETED (an earlier delivery already
   * applied it) or FAILED (a later real failure must not be silently
   * overwritten by a stale, now out-of-order confirmation) is left alone.
   */
  private async confirmCoexistenceSync(
    tenantId: string,
    body: WhatsappWebhookBody,
    statusField:
      | 'coexistence_state_sync_status'
      | 'coexistence_history_sync_status',
    atField: 'coexistence_state_sync_at' | 'coexistence_history_sync_at',
  ): Promise<void> {
    const phoneNumberId = this.extractPhoneNumberId(
      body as unknown as Record<string, unknown>,
    );
    if (!phoneNumberId) {
      this.logger.warn(
        `[cid=${this.ctx.getCorrelationId() ?? '-'}] Coexistence sync confirmation carried no phone_number_id (tenant=${tenantId}) — cannot update sync status`,
      );
      return;
    }
    const account = await this.accounts.findOne({
      where: {
        phone_number_id: phoneNumberId,
        tenant: { id: tenantId },
        deleted_at: IsNull(),
      },
    });
    if (
      !account ||
      account[statusField] !== COEXISTENCE_SYNC_STATUS.IN_PROGRESS
    ) {
      return;
    }
    await this.accounts.update(account.id, {
      [statusField]: COEXISTENCE_SYNC_STATUS.COMPLETED,
      [atField]: new Date(),
    });
    this.logger.log(
      `COEXISTENCE_SYNC_CONFIRMED account=${account.id} field=${statusField}`,
    );
  }

  // ──────────────────────────── Private helpers ──────────────────────────── //

  /**
   * Resolves the owning tenant from a Meta webhook payload.
   *
   * This is THE trusted mapping (`metadata.phone_number_id` → WhatsappAccount →
   * tenant) — the only thing deciding whose conversation an inbound patient
   * message belongs to. It must therefore be exact, not best-effort:
   *  - soft-deleted accounts are excluded (a disconnected number must not keep
   *    routing a clinic's messages to its former owner);
   *  - `phone_number_id` is unique among live accounts (partial unique index),
   *    so this lookup resolves to at most one tenant rather than an arbitrary
   *    row among several claimants.
   * Unresolvable events are still stored (tenant-less) for diagnostics, and
   * never guessed at.
   */
  private async resolveTenantFromPayload(
    payload: Record<string, unknown> | undefined,
  ): Promise<string | undefined> {
    // Template events carry a WABA + template id instead of a phone number.
    // The tenant is whoever already OWNS that exact (waba_id, template id)
    // row — an event can attribute itself only to an existing template, never
    // introduce one.
    const templateEvent = this.templateEventFromBody(
      payload as WhatsappWebhookBody,
    );
    if (templateEvent) {
      const tenants = await this.templateSync?.tenantsForTemplate(
        templateEvent.wabaId,
        templateEvent.templateId,
      );
      return tenants && tenants.length > 0 ? tenants[0] : undefined;
    }

    const accountEvent = this.accountEventFromBody(
      payload as WhatsappWebhookBody,
    );
    if (accountEvent) return this.soleHolderOfWaba(accountEvent.wabaId);

    const phoneNumberId = this.extractPhoneNumberId(payload);
    if (!phoneNumberId) return undefined;
    const account = await this.accounts.findOne({
      where: { phone_number_id: phoneNumberId, deleted_at: IsNull() },
      relations: { tenant: true },
    });
    if (!account) {
      this.logger.warn(
        `[cid=${this.ctx.getCorrelationId() ?? '-'}] Inbound webhook for unknown/disconnected phone_number_id — event stored without a tenant`,
      );
      return undefined;
    }
    return account.tenant?.id;
  }

  /**
   * The template-lifecycle facts of a webhook body, or `undefined` when the
   * change is not a template event / lacks the identifying fields. Meta sends
   * `message_template_id` as a JSON integer; it is normalised to a string
   * because that is how `provider_template_id` is stored.
   */
  private templateEventFromBody(
    body: WhatsappWebhookBody | undefined,
  ): TemplateWebhookEvent | undefined {
    const entries =
      body?.entry ??
      (body?.payload as { entry?: MetaWebhookEntry[] } | undefined)?.entry;
    const entry = entries?.[0];
    const change = entry?.changes?.[0];
    const field = change?.field;
    if (!field || !TEMPLATE_WEBHOOK_FIELDS.has(field)) return undefined;

    const value = (change?.value ?? {}) as Record<string, unknown>;
    const rawId = value.message_template_id;
    const templateId =
      typeof rawId === 'number' || typeof rawId === 'string'
        ? String(rawId)
        : undefined;
    const wabaId = entry?.id !== undefined ? String(entry.id) : undefined;
    const eventTime = Number(entry?.time);
    if (!templateId || !wabaId || !Number.isFinite(eventTime)) return undefined;

    const rejection = value.rejection_info as
      | { recommendation?: string }
      | undefined;
    const isCategory = field === 'template_category_update';
    const other = value.other_info as
      | { title?: unknown; description?: unknown }
      | undefined;
    const disable = value.disable_info as
      | { disable_date?: unknown }
      | undefined;
    const statusDetail =
      [textOf(other?.title), textOf(other?.description)]
        .filter(Boolean)
        .join(': ') ||
      (disable?.disable_date !== undefined && disable?.disable_date !== null
        ? `disable_date: ${String(disable.disable_date)}`
        : '');
    const categoryUpdateAt = Number(value.category_update_timestamp);
    return {
      field: field as TemplateWebhookEvent['field'],
      wabaId,
      templateId,
      eventTime,
      event: typeof value.event === 'string' ? value.event : undefined,
      reason: typeof value.reason === 'string' ? value.reason : null,
      rejectionRecommendation:
        typeof rejection?.recommendation === 'string'
          ? rejection.recommendation
          : undefined,
      category: isCategory
        ? typeof value.new_category === 'string'
          ? value.new_category
          : undefined
        : typeof value.message_template_category === 'string'
          ? value.message_template_category
          : undefined,
      impendingCategoryChange:
        isCategory && value.correct_category !== undefined,
      ...(statusDetail ? { statusDetail: statusDetail.slice(0, 500) } : {}),
      ...(isCategory && textOf(value.previous_category)
        ? { previousCategory: textOf(value.previous_category) }
        : {}),
      ...(isCategory && textOf(value.correct_category)
        ? { correctCategory: textOf(value.correct_category) }
        : {}),
      ...(isCategory && Number.isFinite(categoryUpdateAt)
        ? { categoryUpdateAt }
        : {}),
      ...(field === 'message_template_quality_update' &&
      textOf(value.new_quality_score)
        ? { qualityScore: textOf(value.new_quality_score)!.toUpperCase() }
        : {}),
      ...(field === 'message_template_components_update'
        ? {
            componentTexts: {
              body: textOf(value.message_template_element),
              header: textOf(value.message_template_title),
              footer: textOf(value.message_template_footer),
            },
          }
        : {}),
    };
  }

  private async applyTemplateEvent(body: WhatsappWebhookBody): Promise<void> {
    const event = this.templateEventFromBody(body);
    if (!event || !this.templateSync) return;
    const outcome = await this.templateSync.applyWebhookEvent(event);
    // Counts only — never the payload. A stale/unknown outcome is normal
    // (redelivery, a template this platform does not mirror), not an error.
    this.logger.debug(
      `[cid=${this.ctx.getCorrelationId() ?? '-'}] template webhook ${event.field} ` +
        `${event.event ?? event.category ?? ''} → ${
          outcome.applied ? `applied(${outcome.rows})` : outcome.reason
        }`,
    );
  }

  /** The facts of an `account_update` change, or undefined for anything else. */
  private accountEventFromBody(
    body: WhatsappWebhookBody | undefined,
  ): AccountUpdateEvent | undefined {
    const entries =
      body?.entry ??
      (body?.payload as { entry?: MetaWebhookEntry[] } | undefined)?.entry;
    const entry = entries?.[0];
    const change = entry?.changes?.[0];
    if (!change?.field || !ACCOUNT_WEBHOOK_FIELDS.has(change.field))
      return undefined;
    const wabaId = entry?.id !== undefined ? String(entry.id) : undefined;
    const eventTime = Number(entry?.time);
    if (!wabaId || !Number.isFinite(eventTime)) return undefined;
    const value = (change.value ?? {}) as Record<string, unknown>;
    return {
      wabaId,
      eventTime,
      event: textOf(value.event),
      value,
    };
  }

  /**
   * The ONE clinic holding a WABA (live accounts). A WABA is never shared
   * between clinics (refused at connection); should a legacy shared one still
   * exist, the event is stored WITHOUT a tenant rather than given to a guess.
   */
  private async soleHolderOfWaba(wabaId: string): Promise<string | undefined> {
    const rows = await this.accounts.find({
      where: { waba_id: wabaId, deleted_at: IsNull() },
      relations: { tenant: true },
    });
    const tenants = [
      ...new Set(rows.map((r) => r.tenant?.id).filter(Boolean)),
    ] as string[];
    if (tenants.length > 1) {
      this.logger.warn(
        `[cid=${this.ctx.getCorrelationId() ?? '-'}] account_update for waba=${wabaId} held by ${tenants.length} clinics — stored without a tenant`,
      );
      return undefined;
    }
    return tenants[0];
  }

  private extractPhoneNumberId(
    payload: Record<string, unknown> | undefined,
  ): string | undefined {
    try {
      const entry = (payload as any)?.entry?.[0];
      const value = entry?.changes?.[0]?.value;
      return value?.metadata?.phone_number_id as string | undefined;
    } catch {
      return undefined;
    }
  }

  /** First entry/change of a Meta payload, regardless of wrapper shape. */
  private firstChangeValue(body: WhatsappWebhookBody) {
    const entries: MetaWebhookEntry[] | undefined =
      body?.entry ?? (body?.payload as { entry?: MetaWebhookEntry[] })?.entry;
    return entries?.[0]?.changes?.[0]?.value;
  }

  /**
   * ZT-H02 — the authenticated timestamp the freshness check compares
   * against the clock. Read from the first message's or status's own
   * `timestamp` field (Unix seconds) inside the signed body — confirmed
   * present on both shapes by Meta's own webhook payload reference
   * (message and status objects each document a `timestamp` field). Not
   * read from any request header: only a value that is actually inside the
   * HMAC-covered raw body counts as authenticated.
   */
  private extractEventTimestamp(body: WhatsappWebhookBody): string | undefined {
    const value = this.firstChangeValue(body);
    const statusTimestamp = value?.statuses?.[0]?.timestamp;
    if (statusTimestamp) return statusTimestamp;
    const messageTimestamp = value?.messages?.[0]?.timestamp;
    if (messageTimestamp) return messageTimestamp;
    // Coexistence — Meta documents `message_echoes` items as message objects
    // (same fields, including `timestamp`), so the same extraction applies.
    const echoTimestamp = value?.message_echoes?.[0]?.timestamp;
    if (echoTimestamp) return echoTimestamp;

    // Template events have no message/status object: their authenticated
    // timestamp is the entry's own `time`, inside the same HMAC-covered body.
    const field = body?.entry?.[0]?.changes?.[0]?.field;
    if (
      field &&
      (TEMPLATE_WEBHOOK_FIELDS.has(field) || ACCOUNT_WEBHOOK_FIELDS.has(field))
    ) {
      const time = body?.entry?.[0]?.time;
      if (time !== undefined && time !== null) return String(time);
    }
    return undefined;
  }

  /**
   * ZT-H02 — the anti-replay verdict for ONE signature-valid unit: whether its
   * authenticated timestamp lies within `META_WEBHOOK_FRESHNESS_TOLERANCE_SECONDS`.
   *
   * Only `'ok'` is ever stored or processed; that is the whole replay guarantee.
   * Any other verdict is ACKNOWLEDGED (200) by `ingest`, not refused with 401.
   * Production incident 2026-12-12: Coexistence onboarding made Meta deliver the
   * number's WhatsApp Business app backlog, items far older than 7 days. Each was
   * refused 401 (663 in under 2 h), and Meta answers a non-200 by re-sending the
   * SAME payload for up to 7 days — it can never become fresh, so the 401 bought
   * no protection (the unit was not going to be processed either way) and only
   * produced an endless retry queue on the clinic's only webhook endpoint, after
   * which no live message was accepted at all. The verdict was also taken on the
   * FIRST change of the whole POST, so one stale item refused a batch that
   * carried live patient messages; it is now taken per unit.
   *
   * Reuses `verifyTimestamp` (Constitution V). HMAC_SHA256_TIMESTAMPED selects
   * the branch that compares: Meta's HMAC covers the whole raw body, and the
   * message/status timestamp is a field inside it, so it is bound to the
   * signature.
   */
  private eventFreshness(body: WhatsappWebhookBody): TimestampVerdict {
    const presented = this.extractEventTimestamp(body);

    // Coexistence — `history`/`smb_app_state_sync` payload schemas are not
    // asserted anywhere in this codebase (see coexistence-webhook.adapter.ts
    // docblock: no verified sample payload was available), so no field name
    // is guessed for a timestamp inside them. The HMAC signature check above
    // (over the exact raw body) still authenticates the request either way;
    // this only means the additional anti-replay freshness window cannot be
    // evaluated for these two specific fields, so it is skipped — scoped
    // exactly to them, so no other event type's protection weakens, and
    // narrower than the fail-closed "missing" branch below, which stays in
    // effect for every field type this codebase DOES assert a timestamp for.
    if (presented === undefined) {
      const field = body?.entry?.[0]?.changes?.[0]?.field;
      if (field === 'history' || field === 'smb_app_state_sync') {
        this.logger.debug(
          `Skipping freshness check for "${field}" — no asserted timestamp field for this Coexistence event type`,
        );
        return 'ok';
      }
    }

    // 'missing' stays fail-closed (spec FR-051): a shape with no discoverable
    // timestamp is never processed — only no longer answered with 401.
    return verifyTimestamp(
      WEBHOOK_SIGNATURE_SCHEME.HMAC_SHA256_TIMESTAMPED,
      presented,
      META_WEBHOOK_FRESHNESS_TOLERANCE_SECONDS,
    );
  }

  /**
   * Maps a Meta change into a coarse event type the worker can branch on:
   * `messages` (inbound message) or `message_status` (sent/delivered/read/failed).
   */
  private deriveEventType(body: WhatsappWebhookBody): string | undefined {
    const value = this.firstChangeValue(body);
    if (!value) return undefined;
    if (Array.isArray(value.statuses) && value.statuses.length > 0)
      return 'message_status';
    if (Array.isArray(value.messages) && value.messages.length > 0)
      return 'messages';
    const field = body?.entry?.[0]?.changes?.[0]?.field;
    return field ?? undefined;
  }

  /**
   * Idempotency key = the WhatsApp message id (`wamid`) of the first message or
   * status in the payload. Meta redelivers events on the same wamid, so this
   * de-duplicates safely. Undefined when the payload carries no wamid.
   *
   * Patient Journey plan (2026-09-16) — the status branch used to be
   * `status:{wamid}` with no status VALUE in the key. Meta sends `sent`,
   * `delivered` and `read` as three separate webhooks for the SAME wamid, so
   * the old key collapsed all three onto one idempotency row: whichever
   * arrived first (almost always `sent`) was stored, and the later
   * `delivered`/`read` events came back as duplicates and were dropped
   * before `applyDeliveryStatuses` ever ran — `scheduled_notifications
   * .delivery_status` essentially never reached DELIVERED/READ, and neither
   * did the campaign-recipient or conversation-timeline axes. Including the
   * status VALUE in the key lets each of the three status events be
   * ingested and processed once, while still deduplicating a genuine Meta
   * redelivery of the identical status. Safe to widen: all three downstream
   * consumers (`NotificationDeliveryService.recordDelivery`,
   * `RecipientDeliveryService`, `MessageStatusService`) are forward-only —
   * see their own docblocks — so an out-of-order or repeated status can
   * never regress or double-apply state. Existing rows keep their old-format
   * key; only the SHAPE of new keys changes.
   */
  private deriveIdempotencyKey(body: WhatsappWebhookBody): string | undefined {
    const value = this.firstChangeValue(body);
    if (!value) return undefined;
    const statusId = value.statuses?.[0]?.id;
    if (statusId) {
      const status = value.statuses?.[0]?.status ?? 'unknown';
      return `status:${statusId}:${status}`;
    }
    const messageId = value.messages?.[0]?.id;
    if (messageId) return `message:${messageId}`;

    // Coexistence — `message_echoes` items carry their own wamid, same as an
    // ordinary message, so the same natural key applies.
    const echoId = value.message_echoes?.[0]?.id;
    if (echoId) return `echo:${echoId}`;

    // Template events: Meta redelivers the identical payload, so the same
    // (field, template, event, time) is the same delivery. `time` is in the
    // key so a template that legitimately returns to a prior state later
    // (PAUSED → APPROVED → PAUSED) is not collapsed into its first occurrence.
    const templateEvent = this.templateEventFromBody(body);
    if (templateEvent) {
      return [
        'tpl',
        templateEvent.field,
        templateEvent.templateId,
        templateEvent.event ??
          templateEvent.category ??
          templateEvent.qualityScore ??
          '-',
        templateEvent.eventTime,
      ].join(':');
    }

    const accountEvent = this.accountEventFromBody(body);
    if (accountEvent) {
      // A content hash too: two different restriction lists can share a time.
      return contentHashKey(
        `acct:${accountEvent.wabaId}:${accountEvent.event ?? '-'}:${accountEvent.eventTime}`,
        accountEvent.value,
      );
    }

    // Coexistence — `history`/`smb_app_state_sync` have no asserted schema
    // (see coexistence-webhook.adapter.ts), so a content hash of the whole
    // change value is the key: identical redeliveries dedupe, a genuinely
    // new chunk/state does not.
    const field = body?.entry?.[0]?.changes?.[0]?.field;
    if (field === 'history' || field === 'smb_app_state_sync') {
      return contentHashKey(field, value);
    }
    return undefined;
  }
}
