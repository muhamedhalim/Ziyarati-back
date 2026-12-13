import { Injectable, Logger, Optional } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, IsNull, LessThan, Not, Repository } from 'typeorm';

import { WhatsappTemplate } from '../../../entities/WhatsApp/WhatsappTemplate';
import { WhatsappAccount } from '../../../entities/WhatsApp/WhatsappAccount';
import { Tenant } from '../../../entities/SaaS-Core/Tenant';
import { AppError, ErrorCode } from '../../../common/errors';

import {
  MetaDebugTokenResult,
  MetaGraphClient,
  MetaTemplate,
} from './meta-graph.client';
import { MetaConfig } from './meta.config';
import {
  SYNC_FAILURE_MESSAGE,
  TemplateSyncFailureReason,
  classifyWabaAccessFailure,
  isInvalidTokenError,
  isWabaAccessError,
} from './template-sync-failure';
import { WHATSAPP_CONNECTION_STATUS } from '../whatsapp.constants';

import {
  ResolvedWhatsappAccount,
  WhatsappAccountResolver,
} from '../routing/whatsapp-account.resolver';
import {
  TEMPLATE_EVENTS_WITHOUT_STATUS_CHANGE,
  mapMetaTemplateStatus,
  normalizeRejectionReason,
} from '../template-status.util';
import { applyRemoteTemplate } from '../template-mirror.util';

type ResolvedWithWaba = ResolvedWhatsappAccount & {
  wabaId: string;
  accessToken: string;
};

/** The column that orders one kind of Meta template event (see `guardedUpdate`). */
type TemplateEventClock =
  | 'status_event_at'
  | 'category_event_at'
  | 'components_event_at'
  | 'quality_score_at';

/** The ordering guard per clock — FIXED SQL, nothing interpolated. */
const TEMPLATE_CLOCK_GUARD: Record<TemplateEventClock, string> = {
  status_event_at: '("status_event_at" IS NULL OR "status_event_at" < :bound)',
  category_event_at:
    '("category_event_at" IS NULL OR "category_event_at" < :bound)',
  components_event_at:
    '("components_event_at" IS NULL OR "components_event_at" < :bound)',
  quality_score_at:
    '("quality_score_at" IS NULL OR "quality_score_at" < :bound)',
};

export interface TemplateSyncResult {
  wabaId: string;
  fetched: number;
  created: number;
  updated: number;
  /** Mirror rows that no longer exist on Meta and were removed. */
  removed: number;
  /** Templates Meta returned that could not be written (logged, not fatal). */
  failed: number;
  syncedAt: Date;
}

/**
 * The slice of a `message_template_status_update` / `template_category_update`
 * webhook change this service needs. `eventTime` is `entry.time` (Unix
 * seconds) — inside the HMAC-signed body, so authenticated.
 */
export interface TemplateWebhookEvent {
  field:
    | 'message_template_status_update'
    | 'template_category_update'
    | 'message_template_quality_update'
    | 'message_template_components_update';
  wabaId: string;
  templateId: string;
  eventTime: number;
  event?: string;
  reason?: string | null;
  rejectionRecommendation?: string;
  /** Status update: Meta's `other_info` (pause/lock) or `disable_info`, as one line. */
  statusDetail?: string;
  category?: string;
  /** `template_category_update` only: a scheduled, not-yet-applied change. */
  impendingCategoryChange?: boolean;
  /** Category update: the category before (applied) … */
  previousCategory?: string;
  /** … or the one Meta will switch to (impending), at `categoryUpdateAt` (Unix s). */
  correctCategory?: string;
  categoryUpdateAt?: number;
  /** Quality update: GREEN / YELLOW / RED / UNKNOWN. */
  qualityScore?: string;
  /** Components update: the new texts Meta reports (buttons are not mirrored). */
  componentTexts?: { body?: string; header?: string; footer?: string };
}

export type TemplateWebhookOutcome =
  | { applied: true; rows: number }
  | {
      applied: false;
      reason: 'unknown-template' | 'stale' | 'no-status-change' | 'ignored';
    };

/**
 * Reconciles local `whatsapp_templates` with Meta.
 *
 * Templates are Meta's data, not ours: Meta owns creation, review and approval,
 * and a business-initiated message can only use a template Meta has APPROVED.
 * Local rows are therefore a MIRROR, and Meta always wins on conflict — a
 * locally-stored "approved" that Meta has since rejected is exactly the state
 * that causes silent campaign failure, so sync overwrites rather than merges.
 *
 * Three ways a verdict reaches the mirror, all through the same write helper:
 *   1. `syncAccount`        — full pull of the WABA (manual + after onboarding);
 *   2. `TemplateService.refresh` — one template on demand;
 *   3. `applyWebhookEvent`  — Meta's push, the fast path.
 * Webhooks can be late, duplicated or out of order, and a pull can overlap
 * one, so every writer is ordered by time, per kind of event (see
 * `guardedUpdate`), rather than by arrival.
 *
 * Identity is `provider_template_id` (Meta's id), not (name, language): a
 * template can be renamed in Meta, and matching on name would create a
 * duplicate. Rows are matched on the provider id first and only fall back to
 * (tenant, name, language) to adopt pre-sync local rows into the mirror — which
 * is also what keeps the existing UNIQUE(tenant, name, language) satisfiable.
 *
 * Tenant isolation: the WABA is always read from a tenant-scoped account, and
 * every write stamps the tenant. A tenant can only ever sync its own WABA. The
 * webhook path resolves rows by (waba_id, provider_template_id) — both must
 * match, and only rows that already exist are touched; an event can never
 * create or move a template.
 */
@Injectable()
export class WhatsappTemplateSyncService {
  private readonly logger = new Logger('WhatsappTemplateSyncService');

  constructor(
    @InjectRepository(WhatsappTemplate)
    private readonly templates: Repository<WhatsappTemplate>,
    @InjectRepository(WhatsappAccount)
    private readonly accounts: Repository<WhatsappAccount>,
    private readonly graph: MetaGraphClient,
    private readonly resolver: WhatsappAccountResolver,
    @Optional() private readonly metaConfig?: MetaConfig,
  ) {}

  /**
   * Syncs every template on the WABA behind `accountId` (or the tenant's
   * default account when omitted).
   */
  async syncAccount(
    tenantId: string,
    accountId?: string,
  ): Promise<TemplateSyncResult> {
    // Reuse the resolver so credentials are decrypted in exactly one place and
    // the same active/expired rules apply as on the send path.
    const resolved = accountId
      ? await this.resolver.byId(tenantId, accountId)
      : await this.resolver.forTenant(tenantId);

    if (!resolved.wabaId || !resolved.accessToken) {
      throw new AppError(ErrorCode.UNPROCESSABLE_ENTITY, {
        message:
          'This WhatsApp account has no connected WhatsApp Business Account to sync.',
        publicContext: { reason: 'NO_WABA' },
      });
    }

    // Taken BEFORE the fetch: anything written after this instant (a webhook
    // landing mid-sync, a template created while we paged) is newer than the
    // snapshot we are about to apply and must not be overwritten by it.
    const startedAt = new Date();
    const remote = await this.fetchRemote(
      tenantId,
      resolved as ResolvedWithWaba,
    );
    const syncedAt = new Date();

    let created = 0;
    let updated = 0;
    let failed = 0;
    for (const template of remote) {
      try {
        const outcome = await this.upsert(
          tenantId,
          resolved.id,
          resolved.wabaId,
          template,
          syncedAt,
          startedAt,
        );
        if (outcome === 'created') created++;
        else if (outcome === 'updated') updated++;
      } catch (err) {
        // One malformed template must not abort the whole reconciliation —
        // every other template's status would stay stale because of it.
        failed++;
        this.logger.warn(
          `Template sync could not write meta id ${template.id} for tenant ${tenantId}: ${(err as Error)?.message}`,
        );
      }
    }

    // Only a COMPLETE, fully-written pull may prune: `listTemplates` throws
    // rather than truncate, and a partial write (failed > 0) is not a basis
    // for declaring anything missing.
    const removed =
      failed === 0
        ? await this.pruneMissing(tenantId, resolved.wabaId, remote, startedAt)
        : 0;

    // Stamp the account so the UI can show "last synced" without scanning rows.
    await this.accounts.update(
      { id: resolved.id },
      { last_synced_at: syncedAt },
    );

    this.logger.log(
      `Tenant ${tenantId} synced ${remote.length} template(s) from waba=${resolved.wabaId} ` +
        `(created=${created}, updated=${updated}, removed=${removed}, failed=${failed})`,
    );
    return {
      wabaId: resolved.wabaId,
      fetched: remote.length,
      created,
      updated,
      removed,
      failed,
      syncedAt,
    };
  }

  /**
   * Best-effort sync used right after onboarding. A template-sync failure must
   * NOT fail the connection — the clinic is connected either way and can retry
   * from the UI, so this logs and swallows.
   */
  async syncAfterOnboarding(
    tenantId: string,
    accountId: string,
  ): Promise<void> {
    try {
      await this.syncAccount(tenantId, accountId);
    } catch (err) {
      this.logger.warn(
        `Post-onboarding template sync failed for tenant ${tenantId} (connection is still valid): ${(err as Error)?.message}`,
      );
    }
  }

  // ─────────────────────────── Failure diagnosis ─────────────────────────── //

  /**
   * `listTemplates`, with Meta's refusal turned into an actionable reason.
   *
   * Meta's original code/subcode/message stay on the error (`publicContext.meta`
   * for the UI's "details", `internalContext` for logs); what changes is the
   * headline and a stable `reason` the frontend can localise. The token itself
   * is never logged or returned.
   */
  private async fetchRemote(
    tenantId: string,
    resolved: ResolvedWithWaba,
  ): Promise<MetaTemplate[]> {
    try {
      return await this.graph.listTemplates(
        resolved.wabaId,
        resolved.accessToken,
      );
    } catch (err) {
      if (!(err instanceof AppError)) throw err;
      const facts = err.internalContext as
        | { httpStatus?: number; metaCode?: number; metaSubcode?: number }
        | undefined;

      let reason: TemplateSyncFailureReason | null = null;
      if (isInvalidTokenError(facts)) {
        reason = 'TOKEN_INVALID';
      } else if (isWabaAccessError(facts)) {
        reason = classifyWabaAccessFailure(
          resolved.wabaId,
          await this.inspectToken(resolved.accessToken),
          this.metaConfig?.appId,
        );
      }
      if (!reason) throw err; // timeouts, rate limits, 5xx: Meta's own message is already right

      if (reason === 'TOKEN_INVALID')
        await this.markExpired(tenantId, resolved.id);

      this.logger.warn(
        `Template sync for tenant ${tenantId} account ${resolved.id} refused by Meta: ` +
          `reason=${reason} code=${facts?.metaCode ?? '-'} subcode=${facts?.metaSubcode ?? '-'}`,
      );
      throw new AppError(ErrorCode.UNPROCESSABLE_ENTITY, {
        message: SYNC_FAILURE_MESSAGE[reason],
        publicContext: {
          ...(err.publicContext ?? {}),
          reason,
          accountId: resolved.id,
        },
        internalContext: {
          ...(err.internalContext ?? {}),
          syncFailureReason: reason,
        },
        cause: err,
      });
    }
  }

  /** `debug_token` for the stored token; `null` when that check itself fails. */
  private async inspectToken(
    token: string,
  ): Promise<MetaDebugTokenResult | null> {
    try {
      return await this.graph.debugToken(token);
    } catch (err) {
      this.logger.warn(
        `Could not inspect the WhatsApp token after a sync refusal: ${(err as Error)?.message}`,
      );
      return null;
    }
  }

  /**
   * Same rule as the send path (Meta 190 → EXPIRED): the resolver stops
   * offering the account and the UI shows "reconnect" instead of a stream of
   * failures. Only moves a CONNECTED account; never throws.
   */
  private async markExpired(
    tenantId: string,
    accountId: string,
  ): Promise<void> {
    try {
      await this.accounts.update(
        {
          id: accountId,
          tenant: { id: tenantId },
          connection_status: WHATSAPP_CONNECTION_STATUS.CONNECTED,
        },
        { connection_status: WHATSAPP_CONNECTION_STATUS.EXPIRED },
      );
    } catch (err) {
      this.logger.warn(
        `Could not mark account ${accountId} expired: ${(err as Error)?.message}`,
      );
    }
  }

  // ─────────────────────────────── Webhook ─────────────────────────────────── //

  /**
   * Which tenants own a template a webhook is about. Used to attribute the
   * stored event row (the payload carries a WABA and a template id, no phone
   * number, so the usual `phone_number_id` → account route cannot resolve it).
   * Both must match; an unknown pair resolves to nobody.
   */
  async tenantsForTemplate(
    wabaId: string,
    templateId: string,
  ): Promise<string[]> {
    const rows = await this.templates.find({
      where: {
        waba_id: wabaId,
        provider_template_id: templateId,
        deleted_at: IsNull(),
      },
      relations: { tenant: true },
      select: { id: true, tenant: { id: true } },
    });
    const holders = await this.holderTenants(wabaId);
    return [
      ...new Set(
        rows
          .map((r) => r.tenant?.id)
          .filter((t): t is string => !!t && holders.has(t)),
      ),
    ];
  }

  /**
   * Tenant isolation for webhooks (audit R3): the clinics that CURRENTLY hold a
   * live number on this WABA. A template row of a clinic that disconnected the
   * WABA (or whose WABA moved to another clinic) is not touched by events about
   * it — that clinic is no longer the WABA's holder, and its stale copy is not
   * sendable anyway (the send path needs a number on the template's WABA).
   */
  private async holderTenants(wabaId: string): Promise<Set<string>> {
    const accounts = await this.accounts.find({
      where: { waba_id: wabaId, deleted_at: IsNull() },
      relations: { tenant: true },
      select: { id: true, tenant: { id: true } },
    });
    return new Set(
      accounts.map((a) => a.tenant?.id).filter((t): t is string => !!t),
    );
  }

  /**
   * Applies one Meta template webhook change to the mirror.
   *
   * Ordering. Meta may deliver late, twice, or out of order, and a pull may
   * race a push. Every write is therefore guarded IN THE UPDATE STATEMENT by
   * the clock of ITS KIND (`status_event_at`, `category_event_at`,
   * `components_event_at`, `quality_score_at`) — a row is only changed when the
   * event is not older than the last write of the same kind, and that clock is
   * moved to the event time. Consequences:
   *   - a duplicate is a no-op (same status written again);
   *   - APPROVED arriving before the earlier PENDING leaves APPROVED in place;
   *   - a pull that already saw the newer state is not regressed by a late event
   *     (a pull stamps every clock);
   *   - a late status event is NOT dropped because a newer category or text
   *     event arrived first (and vice versa).
   * Comparison is at second resolution (Meta's `time` is Unix seconds): an
   * event stamped in the same second as the row is applied, since a no-op
   * rewrite is harmless and dropping a real one is not.
   */
  async applyWebhookEvent(
    ev: TemplateWebhookEvent,
  ): Promise<TemplateWebhookOutcome> {
    const found = await this.templates.find({
      where: {
        waba_id: ev.wabaId,
        provider_template_id: ev.templateId,
        deleted_at: IsNull(),
      },
      relations: { tenant: true },
    });
    const holders = await this.holderTenants(ev.wabaId);
    const rows = found.filter(
      (r) => !!r.tenant?.id && holders.has(r.tenant.id),
    );
    if (rows.length === 0)
      return { applied: false, reason: 'unknown-template' };

    const at = new Date(ev.eventTime * 1000);
    // Strictly-before-the-NEXT-second keeps same-second events applicable.
    const notNewerThan = new Date((ev.eventTime + 1) * 1000);

    if (ev.field === 'message_template_quality_update') {
      if (!ev.qualityScore) return { applied: false, reason: 'ignored' };
      // Ordered on its OWN clock: a rating is independent of the review status,
      // so it neither waits for nor blocks a status event.
      const res = await this.guardedUpdate(
        rows,
        notNewerThan,
        at,
        { quality_score: ev.qualityScore },
        'quality_score_at',
      );
      return res > 0
        ? { applied: true, rows: res }
        : { applied: false, reason: 'stale' };
    }

    if (ev.field === 'message_template_components_update') {
      return this.applyComponentTexts(rows, ev, at, notNewerThan);
    }

    if (ev.field === 'template_category_update') {
      if (ev.impendingCategoryChange) {
        // Announced, not applied: the template keeps its category (and price)
        // until Meta switches it; the clinic is shown what is coming.
        if (!ev.correctCategory) return { applied: false, reason: 'ignored' };
        const res = await this.guardedUpdate(
          rows,
          notNewerThan,
          at,
          {
            pending_category: ev.correctCategory,
            pending_category_at: ev.categoryUpdateAt
              ? new Date(ev.categoryUpdateAt * 1000)
              : null,
          },
          'category_event_at',
        );
        return res > 0
          ? { applied: true, rows: res }
          : { applied: false, reason: 'stale' };
      }
      if (!ev.category) return { applied: false, reason: 'ignored' };
      const res = await this.guardedUpdate(
        rows,
        notNewerThan,
        at,
        {
          category: ev.category,
          ...(ev.previousCategory
            ? { previous_category: ev.previousCategory }
            : {}),
          pending_category: null,
          pending_category_at: null,
        },
        'category_event_at',
      );
      return res > 0
        ? { applied: true, rows: res }
        : { applied: false, reason: 'stale' };
    }

    const event = ev.event?.toUpperCase();
    if (!event) return { applied: false, reason: 'ignored' };

    if (event === 'DELETED') {
      let removed = 0;
      for (const row of rows) {
        // A deletion is a review-state change: ordered on the status clock.
        const clock = row.status_event_at ?? row.last_synced_at;
        const newer =
          clock && new Date(clock).getTime() >= notNewerThan.getTime();
        if (newer) continue;
        await this.templates.softRemove(row);
        removed++;
      }
      return removed > 0
        ? { applied: true, rows: removed }
        : { applied: false, reason: 'stale' };
    }

    if (event === 'FLAGGED') {
      // A quality warning on a template that stays APPROVED (sendable): kept
      // as Meta's word, the review status is untouched.
      const res = await this.guardedUpdate(
        rows,
        notNewerThan,
        at,
        {
          meta_status: 'FLAGGED',
          meta_status_detail: ev.statusDetail ?? null,
        },
        'status_event_at',
      );
      return res > 0
        ? { applied: true, rows: res }
        : { applied: false, reason: 'stale' };
    }

    if (TEMPLATE_EVENTS_WITHOUT_STATUS_CHANGE.has(event)) {
      return { applied: false, reason: 'no-status-change' };
    }

    const status = mapMetaTemplateStatus(event, (unknown) =>
      this.logger.warn(
        `Unknown Meta template event "${unknown}" — treating as pending (not sendable)`,
      ),
    );
    const base = normalizeRejectionReason(ev.reason);
    const reason =
      base && ev.rejectionRecommendation
        ? `${base}: ${ev.rejectionRecommendation}`
        : base;

    const res = await this.guardedUpdate(
      rows,
      notNewerThan,
      at,
      {
        status,
        meta_status: event.slice(0, 30),
        meta_status_detail: ev.statusDetail ?? null,
        rejected_reason: (reason ?? null) as unknown as string,
      },
      'status_event_at',
    );
    // The category a status event carries is ordered on the CATEGORY clock: a
    // newer recategorisation that arrived first must not be undone by it.
    if (ev.category) {
      await this.guardedUpdate(
        rows,
        notNewerThan,
        at,
        { category: ev.category },
        'category_event_at',
      );
    }
    if (res === 0) return { applied: false, reason: 'stale' };
    this.logger.log(
      `Template ${ev.templateId} on waba=${ev.wabaId} → ${status} (webhook event ${event})`,
    );
    return { applied: true, rows: res };
  }

  /**
   * Writes `patch` on the rows not already written by something NEWER OF THE
   * SAME KIND, judged on that kind's own `clock` (review status, category,
   * component texts, quality rating), and moves the clock to `at`.
   *
   * Per-kind clocks: a late but valid event of one kind is never dropped
   * because a newer event of another kind arrived first. A full read from Meta
   * stamps every clock (`stampMetaClocks`), so no webhook older than that read
   * can overwrite it. A NULL clock (a row never written by Meta) accepts.
   * `last_synced_at` keeps meaning "last write from Meta" and only moves
   * forward.
   */
  private async guardedUpdate(
    rows: WhatsappTemplate[],
    notNewerThan: Date,
    at: Date,
    patch: Partial<WhatsappTemplate>,
    clock: TemplateEventClock,
  ): Promise<number> {
    const set: Record<string, unknown> = { ...patch, [clock]: at };
    if (clock !== 'quality_score_at') {
      set.last_synced_at = () =>
        'GREATEST(COALESCE("last_synced_at", :at), :at)';
    }
    const result = await this.templates
      .createQueryBuilder()
      .update(WhatsappTemplate)
      .set(set as never)
      .where('id IN (:...ids)', { ids: rows.map((r) => r.id) })
      .andWhere(TEMPLATE_CLOCK_GUARD[clock], { bound: notNewerThan })
      .setParameter('at', at)
      .execute();
    return result.affected ?? 0;
  }

  /**
   * `message_template_components_update`: Meta reports the template's texts
   * after an edit. The stored components are updated IN PLACE (body, text
   * header, footer); buttons and examples are left to the next pull, which
   * carries the full structure. The status change that follows an edit comes
   * as its own status event.
   */
  private async applyComponentTexts(
    rows: WhatsappTemplate[],
    ev: TemplateWebhookEvent,
    at: Date,
    notNewerThan: Date,
  ): Promise<TemplateWebhookOutcome> {
    const texts = ev.componentTexts;
    if (!texts || (!texts.body && !texts.header && !texts.footer))
      return { applied: false, reason: 'ignored' };
    let applied = 0;
    for (const row of rows) {
      const envelope = row.components as
        | { components?: Array<Record<string, unknown>> }
        | undefined;
      const list = Array.isArray(envelope?.components)
        ? envelope!.components!.map((c) => ({ ...c }))
        : null;
      if (!list) continue;
      for (const c of list) {
        const type = String(c.type ?? '').toUpperCase();
        if (type === 'BODY' && texts.body) c.text = texts.body;
        if (type === 'FOOTER' && texts.footer) c.text = texts.footer;
        if (
          type === 'HEADER' &&
          texts.header &&
          String(c.format ?? 'TEXT').toUpperCase() === 'TEXT'
        )
          c.text = texts.header;
      }
      applied += await this.guardedUpdate(
        [row],
        notNewerThan,
        at,
        { components: { ...envelope, components: list } },
        'components_event_at',
      );
    }
    return applied > 0
      ? { applied: true, rows: applied }
      : { applied: false, reason: 'stale' };
  }

  // ──────────────────────────── Private helpers ──────────────────────────── //

  private async upsert(
    tenantId: string,
    accountId: string,
    wabaId: string,
    remote: MetaTemplate,
    syncedAt: Date,
    startedAt: Date,
  ): Promise<'created' | 'updated' | 'skipped'> {
    const existing = await this.findLocal(tenantId, accountId, wabaId, remote);

    // Something wrote this row (a webhook, a refresh) AFTER our snapshot began:
    // the snapshot is the older of the two, so it must not win.
    if (
      existing?.last_synced_at &&
      new Date(existing.last_synced_at).getTime() > startedAt.getTime()
    ) {
      return 'skipped';
    }

    const row =
      existing ?? this.templates.create({ tenant: { id: tenantId } as Tenant });
    const isNew = !existing;

    // Revives a tombstone (a row removed locally while the template still
    // exists on Meta) instead of colliding with its unique key.
    row.deleted_at = null as unknown as undefined;
    row.waba_id = wabaId;
    row.whatsapp_account = { id: accountId } as WhatsappAccount;
    applyRemoteTemplate(row, remote, syncedAt, (unknown) =>
      this.logger.warn(
        `Unknown Meta template status "${unknown}" — treating as pending (not sendable)`,
      ),
    );

    await this.templates.save(row);
    return isNew ? 'created' : 'updated';
  }

  /**
   * Match on Meta's id first (survives renames); fall back to
   * (tenant, THIS WABA, name, language) to adopt a pre-sync local row instead
   * of colliding with its UNIQUE key. Soft-deleted rows are INCLUDED — the
   * unique key covers them, so a tombstone is the row to reuse, not a reason
   * to insert.
   *
   * The name fallback never crosses WABAs: the same name on another WABA of
   * this clinic is a different Meta template with its own approval, and
   * matching it would move that row (and its verdict) onto this WABA. The one
   * WABA-less row it may take over is a never-submitted draft (no Meta id, no
   * WABA yet) whose account is this one or unset — the clinic's own copy of
   * the template that Meta now reports here.
   */
  private async findLocal(
    tenantId: string,
    accountId: string,
    wabaId: string,
    remote: MetaTemplate,
  ): Promise<WhatsappTemplate | null> {
    const byProviderId = await this.templates.findOne({
      where: { tenant: { id: tenantId }, provider_template_id: remote.id },
      withDeleted: true,
      relations: { whatsapp_account: true },
    });
    if (byProviderId) return byProviderId;

    const onThisWaba = await this.templates.findOne({
      where: {
        tenant: { id: tenantId },
        waba_id: wabaId,
        name: remote.name,
        language: remote.language,
      },
      withDeleted: true,
    });
    if (onThisWaba) return onThisWaba;

    const draft = await this.templates.findOne({
      where: {
        tenant: { id: tenantId },
        waba_id: IsNull(),
        provider_template_id: IsNull(),
        name: remote.name,
        language: remote.language,
        deleted_at: IsNull(),
      },
      relations: { whatsapp_account: true },
    });
    if (
      draft &&
      (!draft.whatsapp_account || draft.whatsapp_account.id === accountId)
    ) {
      return draft;
    }
    return null;
  }

  /**
   * A template that Meta no longer lists does not exist: sending it would be
   * refused, and showing it "approved" is a lie. Rows are removed (soft) rather
   * than flagged — there is nothing left to refresh them from.
   *
   * Scope is deliberately narrow: this tenant, THIS WABA, rows that came from
   * Meta (have a provider id), and rows older than the snapshot (a template
   * created while the sync was paging is not "missing", it is newer).
   */
  private async pruneMissing(
    tenantId: string,
    wabaId: string,
    remote: MetaTemplate[],
    startedAt: Date,
  ): Promise<number> {
    const remoteIds = remote.map((t) => t.id);
    const stale = await this.templates.find({
      where: {
        tenant: { id: tenantId },
        waba_id: wabaId,
        provider_template_id:
          remoteIds.length > 0 ? Not(In(remoteIds)) : Not(IsNull()),
        deleted_at: IsNull(),
        created_at: LessThan(startedAt),
      },
    });
    const gone = stale.filter(
      (r) =>
        !r.last_synced_at ||
        new Date(r.last_synced_at).getTime() <= startedAt.getTime(),
    );
    for (const row of gone) await this.templates.softRemove(row);
    return gone.length;
  }
}
