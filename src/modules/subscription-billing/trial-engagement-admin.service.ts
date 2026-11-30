import { Injectable } from '@nestjs/common';
import { DataSource } from 'typeorm';

import { AppError, ErrorCode } from '../../common/errors';
import { SystemSettingService } from '../platform/system-setting.service';

import { BillingModeService } from './billing-mode.service';
import { resolveTrialEngagementConfig } from './trial-engagement.config';
import { paidSubscriptionExistsSql } from './trial-engagement.service';
import { trialMessageEmailKey } from './trial-engagement-keys';
import {
  daysRemaining,
  nextScheduledMessage,
  trialDurationDays,
} from './trial-engagement.schedule';
import {
  WINDOW_SWEEP_HORIZON_MS,
  nextWindowSlot,
} from './trial-window.schedule';
import type {
  ListTrialEngagementQueryDto,
  ListTrialFeedbackQueryDto,
  ListTrialMessagesQueryDto,
  TrialKind,
} from './dto/list-trial-engagement.query.dto';
import { parsePlatformInstant } from '../scheduling/timezone.util';

/** What the admin sees about one message — shared by the per-trial "last message" and the message log. */
export interface TrialMessageView {
  id: string;
  stage: string;
  sequence: number;
  /** Lifecycle of the message as a whole (PENDING / PROCESSING / SENT / FAILED / CANCELLED). */
  status: string;
  inAppStatus: string;
  emailStatus: string;
  /** Provider-side outcome from `email_logs` (QUEUED / SENT / FAILED …) when an email was handed over. */
  emailDelivery: string | null;
  dueAt: Date;
  processedAt: Date | null;
  /** When the email provider accepted the message (null until it did). */
  sentAt: Date | null;
  /** The provider's id for the accepted email — what support quotes to the provider. */
  providerMessageId: string | null;
  /** Why a CANCELLED message was not sent (MISSED, PAID, WINDOW_CHANGED …). */
  cancelReason: string | null;
  lastError: string | null;
  attempts: number;
}

export interface TrialEngagementRow {
  /** PLAN: a trial subscription. CLINIC: the automatic trial every approved clinic gets (no subscription row). */
  kind: TrialKind;
  /** LIVE while the trial runs; ENDED for a clinic trial that ended inside the reporting horizon. */
  state: 'LIVE' | 'ENDED';
  subscriptionId: string | null;
  tenant: { id: string; name: string; slug: string };
  planName: string | null;
  startsAt: Date;
  endsAt: Date;
  durationDays: number;
  daysRemaining: number;
  /** The most recent ledger entry, with each channel's outcome. */
  lastMessage: TrialMessageView | null;
  /** Next message the schedule will produce; null when none is left or messaging is off. */
  nextMessage: { stage: string; sequence: number; dueAt: Date } | null;
  messagesSent: number;
  messagesFailed: number;
  /** Messages recorded CANCELLED (missed, paid, window changed …) — never silently skipped. */
  messagesCancelled: number;
  rating: number | null;
}

export interface TrialEngagementPage {
  data: TrialEngagementRow[];
  total: number;
  page: number;
  limit: number;
  serverNow: Date;
  /** Whether the engine is live (switch on AND paid mode) — explains an empty "next message". */
  messagingActive: boolean;
  followUpIntervalDays: number;
}

export interface TrialMessageLogRow extends TrialMessageView {
  kind: TrialKind;
  subscriptionId: string | null;
  tenant: { id: string; name: string; slug: string };
}

export interface TrialMessageLogPage {
  data: TrialMessageLogRow[];
  total: number;
  page: number;
  limit: number;
  /** Counts over the WHOLE filtered set (not the page), so the headline does not move while paging. */
  summary: {
    byStatus: Record<string, number>;
    byEmailStatus: Record<string, number>;
  };
}

export interface TrialFeedbackPage {
  data: {
    id: string;
    rating: number;
    comment: string | null;
    createdAt: Date;
    updatedAt: Date;
    tenant: { id: string; name: string; slug: string };
    subscriptionStatus: string;
  }[];
  total: number;
  page: number;
  limit: number;
  summary: { count: number; average: number | null; byRating: number[] };
}

/** Escapes `%`, `_` and `\` so a search term is matched literally by ILIKE. */
const likePattern = (term: string): string =>
  `%${term.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;

interface LedgerRow {
  id: string;
  subscription_id: string | null;
  stage: string;
  sequence: number;
  status: string;
  in_app_status: string;
  email_status: string;
  due_at: Date;
  processed_at: Date | null;
  sent_at: Date | null;
  provider_message_id: string | null;
  cancel_reason: string | null;
  last_error: string | null;
  attempts: number;
}

const LEDGER_COLUMNS = `m.id, m.subscription_id, m.stage, m.sequence, m.status,
       m.in_app_status, m.email_status, m.due_at, m.processed_at, m.sent_at,
       m.provider_message_id, m.cancel_reason, m.last_error, m.attempts`;

const toView = (
  m: LedgerRow,
  delivery: Map<string, string>,
): TrialMessageView => ({
  id: m.id,
  stage: m.stage,
  sequence: m.sequence,
  status: m.status,
  inAppStatus: m.in_app_status,
  emailStatus: m.email_status,
  emailDelivery: delivery.get(trialMessageEmailKey(m.id)) ?? null,
  dueAt: m.due_at,
  processedAt: m.processed_at,
  sentAt: m.sent_at,
  providerMessageId: m.provider_message_id,
  cancelReason: m.cancel_reason,
  lastError: m.last_error,
  attempts: m.attempts,
});

/**
 * Super-admin read model for the "Trials" tab. Read-only; one query per
 * concern per PAGE (never per row). Cadence facts — days left, the next
 * scheduled message — come from the same pure schedule modules the sweep uses,
 * so this screen cannot drift from what the engine will actually do.
 *
 * Two kinds of trial are reported (subscription audit 2026-11-11, SUB-10):
 * a PLAN trial (a `subscriptions` TRIAL row) and the CLINIC trial every approved
 * clinic gets automatically (`tenants.trial_*`, no subscription row — which the
 * old report could not see at all). Both share one ledger.
 */
@Injectable()
export class TrialEngagementAdminService {
  constructor(
    private readonly dataSource: DataSource,
    private readonly settings: SystemSettingService,
    private readonly billingMode: BillingModeService,
  ) {}

  async listTrials(
    query: ListTrialEngagementQueryDto,
    now: Date = new Date(),
  ): Promise<TrialEngagementPage> {
    const cfg = await resolveTrialEngagementConfig(
      this.settings,
      this.billingMode,
    );
    const search = query.search ? likePattern(query.search) : null;
    const horizon = new Date(now.getTime() - WINDOW_SWEEP_HORIZON_MS);

    // PLAN trials: live TRIAL subscriptions. CLINIC trials: a window that is
    // running or ended inside the horizon, for a clinic that has neither a trial
    // subscription (it would be listed above) nor a paid one (it already converted).
    const trials: {
      kind: TrialKind;
      subscription_id: string | null;
      starts_at: Date;
      ends_at: Date;
      tenant_id: string;
      tenant_name: string;
      tenant_slug: string;
      plan_name: string | null;
      total_count: number;
    }[] = await this.dataSource.query(
      `WITH trials AS (
         SELECT 'PLAN'::text AS kind, s.id AS subscription_id, s.starts_at, s.ends_at,
                t.id AS tenant_id, t.name AS tenant_name, t.slug AS tenant_slug,
                p.name AS plan_name
           FROM subscriptions s
           JOIN tenants t ON t.id = s."tenantId" AND t.deleted_at IS NULL
           JOIN subscription_plans p ON p.id = s."planId"
          WHERE s.status = 'TRIAL' AND s.deleted_at IS NULL
         UNION ALL
         SELECT 'CLINIC'::text, NULL::uuid, t.trial_started_at, t.trial_ends_at,
                t.id, t.name, t.slug, NULL::text
           FROM tenants t
          WHERE t.deleted_at IS NULL
            AND t.trial_started_at IS NOT NULL
            AND t.trial_ends_at > $6
            AND NOT EXISTS (
              SELECT 1 FROM subscriptions ts
               WHERE ts."tenantId" = t.id AND ts.deleted_at IS NULL
                 AND ts.status = 'TRIAL')
            AND NOT EXISTS (${paidSubscriptionExistsSql('t.id')})
       )
       SELECT *, count(*) OVER()::int AS total_count
         FROM trials
        WHERE ($1::text IS NULL OR tenant_name ILIKE $1 OR tenant_slug ILIKE $1)
          AND ($2::text IS NULL OR kind = $2)
        ORDER BY (ends_at <= $5) ASC, ends_at ASC, tenant_id ASC, subscription_id ASC NULLS LAST
        LIMIT $3 OFFSET $4`,
      [
        search,
        query.kind ?? null,
        query.limit,
        (query.page - 1) * query.limit,
        now,
        horizon,
      ],
    );

    const subIds = trials
      .map((r) => r.subscription_id)
      .filter((v): v is string => v !== null);
    const clinicIds = trials
      .filter((r) => r.subscription_id === null)
      .map((r) => r.tenant_id);
    const rowKey = (r: { subscription_id: string | null; tenant_id: string }) =>
      r.subscription_id ?? r.tenant_id;

    const [latest, counts, ratings] = trials.length
      ? await Promise.all([
          this.latestMessages(subIds, clinicIds),
          this.messageCounts(subIds, clinicIds),
          this.ratings(subIds),
        ])
      : [new Map(), new Map(), new Map()];

    const delivery = await this.emailOutcomes(
      [...latest.values()].map((m) => trialMessageEmailKey(m.id)),
    );

    const data = trials.map((r): TrialEngagementRow => {
      const trial = { startsAt: r.starts_at, endsAt: r.ends_at };
      const last = latest.get(rowKey(r));
      const next = cfg.active
        ? r.kind === 'CLINIC'
          ? nextWindowSlot(trial, now)
          : nextScheduledMessage(trial, now, cfg)
        : null;
      const c = counts.get(rowKey(r));
      return {
        kind: r.kind,
        state: r.ends_at.getTime() <= now.getTime() ? 'ENDED' : 'LIVE',
        subscriptionId: r.subscription_id,
        tenant: { id: r.tenant_id, name: r.tenant_name, slug: r.tenant_slug },
        planName: r.plan_name,
        startsAt: r.starts_at,
        endsAt: r.ends_at,
        durationDays: trialDurationDays(trial),
        daysRemaining: daysRemaining(r.ends_at, now),
        lastMessage: last ? toView(last, delivery) : null,
        nextMessage: next
          ? { stage: next.stage, sequence: next.sequence, dueAt: next.dueAt }
          : null,
        messagesSent: c?.sent ?? 0,
        messagesFailed: c?.failed ?? 0,
        messagesCancelled: c?.cancelled ?? 0,
        rating: r.subscription_id
          ? (ratings.get(r.subscription_id) ?? null)
          : null,
      };
    });

    return {
      data,
      total: trials[0]?.total_count ?? 0,
      page: query.page,
      limit: query.limit,
      serverNow: now,
      messagingActive: cfg.active,
      followUpIntervalDays: cfg.followUpIntervalDays,
    };
  }

  /**
   * One row per ledger message, newest due first. The same filters drive the
   * page and the summary, so the headline counts always describe what is listed.
   */
  async listMessages(
    query: ListTrialMessagesQueryDto,
  ): Promise<TrialMessageLogPage> {
    const from = query.from ? parsePlatformInstant(query.from) : null;
    const to = query.to ? parsePlatformInstant(query.to) : null;
    if (from && to && from.getTime() > to.getTime()) {
      throw new AppError(ErrorCode.VALIDATION_ERROR, {
        message: '"from" must not be later than "to".',
      });
    }

    const params: unknown[] = [];
    const where: string[] = [];
    const add = (sql: string, value: unknown) => {
      params.push(value);
      where.push(sql.replace('?', `$${params.length}`));
    };
    if (query.tenantId) add('m.tenant_id = ?::uuid', query.tenantId);
    if (query.search) {
      params.push(likePattern(query.search));
      where.push(
        `(t.name ILIKE $${params.length} OR t.slug ILIKE $${params.length})`,
      );
    }
    if (query.kind === 'PLAN') where.push('m.subscription_id IS NOT NULL');
    if (query.kind === 'CLINIC') where.push('m.subscription_id IS NULL');
    if (query.stage) add('m.stage = ?', query.stage);
    if (query.status) add('m.status = ?', query.status);
    if (query.emailStatus) add('m.email_status = ?', query.emailStatus);
    if (query.inAppStatus) add('m.in_app_status = ?', query.inAppStatus);
    if (from) add('m.due_at >= ?', from);
    if (to) add('m.due_at <= ?', to);

    const filter = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const base = `FROM trial_engagement_messages m JOIN tenants t ON t.id = m.tenant_id ${filter}`;

    const [rows, byStatus, byEmail] = await Promise.all([
      this.dataSource.query(
        `SELECT ${LEDGER_COLUMNS}, t.id AS tenant_id, t.name AS tenant_name,
                t.slug AS tenant_slug, count(*) OVER()::int AS total_count
           ${base}
          ORDER BY m.due_at DESC, m.id DESC
          LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
        [...params, query.limit, (query.page - 1) * query.limit],
      ) as Promise<
        (LedgerRow & {
          tenant_id: string;
          tenant_name: string;
          tenant_slug: string;
          total_count: number;
        })[]
      >,
      this.dataSource.query(
        `SELECT m.status AS k, count(*)::int AS n ${base} GROUP BY m.status`,
        params,
      ) as Promise<{ k: string; n: number }[]>,
      this.dataSource.query(
        `SELECT m.email_status AS k, count(*)::int AS n ${base} GROUP BY m.email_status`,
        params,
      ) as Promise<{ k: string; n: number }[]>,
    ]);

    const delivery = await this.emailOutcomes(
      rows.map((r) => trialMessageEmailKey(r.id)),
    );

    return {
      data: rows.map(
        (r): TrialMessageLogRow => ({
          ...toView(r, delivery),
          kind: r.subscription_id ? 'PLAN' : 'CLINIC',
          subscriptionId: r.subscription_id,
          tenant: {
            id: r.tenant_id,
            name: r.tenant_name,
            slug: r.tenant_slug,
          },
        }),
      ),
      total: rows[0]?.total_count ?? 0,
      page: query.page,
      limit: query.limit,
      summary: {
        byStatus: Object.fromEntries(byStatus.map((r) => [r.k, r.n])),
        byEmailStatus: Object.fromEntries(byEmail.map((r) => [r.k, r.n])),
      },
    };
  }

  async listFeedback(
    query: ListTrialFeedbackQueryDto,
  ): Promise<TrialFeedbackPage> {
    const rating = query.rating ?? null;
    const [rows, stats] = await Promise.all([
      this.dataSource.query(
        `SELECT f.id, f.rating, f.comment, f.created_at, f.updated_at,
                t.id AS tenant_id, t.name AS tenant_name, t.slug AS tenant_slug,
                s.status AS subscription_status,
                count(*) OVER()::int AS total_count
           FROM trial_feedback f
           JOIN tenants t ON t.id = f.tenant_id
           JOIN subscriptions s ON s.id = f.subscription_id
          WHERE ($1::int IS NULL OR f.rating = $1)
          ORDER BY f.created_at DESC, f.id DESC
          LIMIT $2 OFFSET $3`,
        [rating, query.limit, (query.page - 1) * query.limit],
      ) as Promise<
        {
          id: string;
          rating: number;
          comment: string | null;
          created_at: Date;
          updated_at: Date;
          tenant_id: string;
          tenant_name: string;
          tenant_slug: string;
          subscription_status: string;
          total_count: number;
        }[]
      >,
      // Summary covers ALL answers, not the current filter, so the headline
      // average does not change while an admin browses one rating.
      this.dataSource.query(
        `SELECT rating, count(*)::int AS n FROM trial_feedback GROUP BY rating`,
      ) as Promise<{ rating: number; n: number }[]>,
    ]);

    const byRating = [0, 0, 0, 0, 0];
    for (const r of stats) byRating[r.rating - 1] = r.n;
    const count = byRating.reduce((a, b) => a + b, 0);
    const sum = byRating.reduce((a, n, i) => a + n * (i + 1), 0);

    return {
      data: rows.map((r) => ({
        id: r.id,
        rating: r.rating,
        comment: r.comment,
        createdAt: r.created_at,
        updatedAt: r.updated_at,
        tenant: { id: r.tenant_id, name: r.tenant_name, slug: r.tenant_slug },
        subscriptionStatus: r.subscription_status,
      })),
      total: rows[0]?.total_count ?? 0,
      page: query.page,
      limit: query.limit,
      summary: {
        count,
        average: count ? Math.round((sum / count) * 100) / 100 : null,
        byRating,
      },
    };
  }

  /**
   * The newest message of each listed trial. A plan trial is keyed by its
   * subscription, a clinic trial (`subscription_id IS NULL`) by its clinic.
   */
  private async latestMessages(subIds: string[], clinicIds: string[]) {
    const rows: (LedgerRow & { row_key: string })[] =
      await this.dataSource.query(
        `SELECT DISTINCT ON (COALESCE(m.subscription_id, m.tenant_id))
                COALESCE(m.subscription_id, m.tenant_id) AS row_key, ${LEDGER_COLUMNS}
           FROM trial_engagement_messages m
          WHERE m.subscription_id = ANY($1::uuid[])
             OR (m.subscription_id IS NULL AND m.tenant_id = ANY($2::uuid[]))
          ORDER BY COALESCE(m.subscription_id, m.tenant_id), m.due_at DESC, m.created_at DESC`,
        [subIds, clinicIds],
      );
    return new Map(rows.map((r) => [r.row_key, r]));
  }

  private async messageCounts(subIds: string[], clinicIds: string[]) {
    const rows: {
      row_key: string;
      sent: number;
      failed: number;
      cancelled: number;
    }[] = await this.dataSource.query(
      `SELECT COALESCE(subscription_id, tenant_id) AS row_key,
              count(*) FILTER (WHERE status = 'SENT')::int AS sent,
              count(*) FILTER (WHERE status = 'FAILED')::int AS failed,
              count(*) FILTER (WHERE status = 'CANCELLED')::int AS cancelled
         FROM trial_engagement_messages
        WHERE subscription_id = ANY($1::uuid[])
           OR (subscription_id IS NULL AND tenant_id = ANY($2::uuid[]))
        GROUP BY COALESCE(subscription_id, tenant_id)`,
      [subIds, clinicIds],
    );
    return new Map(rows.map((r) => [r.row_key, r]));
  }

  private async ratings(ids: string[]) {
    if (ids.length === 0) return new Map<string, number>();
    const rows: { subscription_id: string; rating: number }[] =
      await this.dataSource.query(
        `SELECT subscription_id, rating FROM trial_feedback
          WHERE subscription_id = ANY($1::uuid[])`,
        [ids],
      );
    return new Map(rows.map((r) => [r.subscription_id, r.rating]));
  }

  /** Provider-side status per email idempotency key. "Sent" means accepted by the provider, not delivered. */
  private async emailOutcomes(keys: string[]): Promise<Map<string, string>> {
    if (keys.length === 0) return new Map();
    const rows: { idempotency_key: string; status: string }[] =
      await this.dataSource.query(
        `SELECT idempotency_key, status FROM email_logs
          WHERE idempotency_key = ANY($1::text[])`,
        [keys],
      );
    return new Map(rows.map((r) => [r.idempotency_key, r.status]));
  }
}
