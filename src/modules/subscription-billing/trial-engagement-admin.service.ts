import { Injectable } from '@nestjs/common';
import { DataSource } from 'typeorm';

import { SystemSettingService } from '../platform/system-setting.service';

import { BillingModeService } from './billing-mode.service';
import { resolveTrialEngagementConfig } from './trial-engagement.config';
import { trialMessageEmailKey } from './trial-engagement-keys';
import {
  daysRemaining,
  nextScheduledMessage,
  trialDurationDays,
} from './trial-engagement.schedule';
import type {
  ListTrialEngagementQueryDto,
  ListTrialFeedbackQueryDto,
} from './dto/list-trial-engagement.query.dto';

export interface TrialEngagementRow {
  subscriptionId: string;
  tenant: { id: string; name: string; slug: string };
  planName: string;
  startsAt: Date;
  endsAt: Date;
  durationDays: number;
  daysRemaining: number;
  /** The most recent ledger entry, with each channel's outcome. */
  lastMessage: {
    id: string;
    stage: string;
    sequence: number;
    status: string;
    inAppStatus: string;
    emailStatus: string;
    /** Provider-side outcome from `email_logs` (QUEUED / SENT / FAILED …) when an email was handed over. */
    emailDelivery: string | null;
    dueAt: Date;
    processedAt: Date | null;
    lastError: string | null;
  } | null;
  /** Next message the schedule will produce; null when none is left or messaging is off. */
  nextMessage: { stage: string; sequence: number; dueAt: Date } | null;
  messagesSent: number;
  messagesFailed: number;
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

/**
 * Super-admin read model for the "Trials" tab. Read-only; one query per
 * concern per PAGE (never per row). Cadence facts — days left, the next
 * scheduled message — come from the same pure schedule module the sweep uses,
 * so this screen cannot drift from what the engine will actually do.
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

    const subs: {
      subscription_id: string;
      starts_at: Date;
      ends_at: Date;
      tenant_id: string;
      tenant_name: string;
      tenant_slug: string;
      plan_name: string;
      total_count: number;
    }[] = await this.dataSource.query(
      `SELECT s.id AS subscription_id, s.starts_at, s.ends_at,
              t.id AS tenant_id, t.name AS tenant_name, t.slug AS tenant_slug,
              p.name AS plan_name, count(*) OVER()::int AS total_count
         FROM subscriptions s
         JOIN tenants t ON t.id = s."tenantId" AND t.deleted_at IS NULL
         JOIN subscription_plans p ON p.id = s."planId"
        WHERE s.status = 'TRIAL' AND s.deleted_at IS NULL
          AND ($1::text IS NULL OR t.name ILIKE $1 OR t.slug ILIKE $1)
        ORDER BY s.ends_at ASC, s.id ASC
        LIMIT $2 OFFSET $3`,
      [search, query.limit, (query.page - 1) * query.limit],
    );

    const ids = subs.map((s) => s.subscription_id);
    const [latest, counts, ratings] = ids.length
      ? await Promise.all([
          this.latestMessages(ids),
          this.messageCounts(ids),
          this.ratings(ids),
        ])
      : [new Map(), new Map(), new Map()];

    const emailKeys = [...latest.values()].map((m) =>
      trialMessageEmailKey(m.id),
    );
    const delivery = await this.emailOutcomes(emailKeys);

    const data = subs.map((s): TrialEngagementRow => {
      const trial = { startsAt: s.starts_at, endsAt: s.ends_at };
      const last = latest.get(s.subscription_id);
      const next = cfg.active ? nextScheduledMessage(trial, now, cfg) : null;
      const c = counts.get(s.subscription_id);
      return {
        subscriptionId: s.subscription_id,
        tenant: { id: s.tenant_id, name: s.tenant_name, slug: s.tenant_slug },
        planName: s.plan_name,
        startsAt: s.starts_at,
        endsAt: s.ends_at,
        durationDays: trialDurationDays(trial),
        daysRemaining: daysRemaining(s.ends_at, now),
        lastMessage: last
          ? {
              id: last.id,
              stage: last.stage,
              sequence: last.sequence,
              status: last.status,
              inAppStatus: last.in_app_status,
              emailStatus: last.email_status,
              emailDelivery:
                delivery.get(trialMessageEmailKey(last.id)) ?? null,
              dueAt: last.due_at,
              processedAt: last.processed_at,
              lastError: last.last_error,
            }
          : null,
        nextMessage: next
          ? { stage: next.stage, sequence: next.sequence, dueAt: next.dueAt }
          : null,
        messagesSent: c?.sent ?? 0,
        messagesFailed: c?.failed ?? 0,
        rating: ratings.get(s.subscription_id) ?? null,
      };
    });

    return {
      data,
      total: subs[0]?.total_count ?? 0,
      page: query.page,
      limit: query.limit,
      serverNow: now,
      messagingActive: cfg.active,
      followUpIntervalDays: cfg.followUpIntervalDays,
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

  private async latestMessages(ids: string[]) {
    const rows: {
      id: string;
      subscription_id: string;
      stage: string;
      sequence: number;
      status: string;
      in_app_status: string;
      email_status: string;
      due_at: Date;
      processed_at: Date | null;
      last_error: string | null;
    }[] = await this.dataSource.query(
      `SELECT DISTINCT ON (subscription_id)
              id, subscription_id, stage, sequence, status, in_app_status,
              email_status, due_at, processed_at, last_error
         FROM trial_engagement_messages
        WHERE subscription_id = ANY($1::uuid[])
        ORDER BY subscription_id, due_at DESC, created_at DESC`,
      [ids],
    );
    return new Map(rows.map((r) => [r.subscription_id, r]));
  }

  private async messageCounts(ids: string[]) {
    const rows: { subscription_id: string; sent: number; failed: number }[] =
      await this.dataSource.query(
        `SELECT subscription_id,
                count(*) FILTER (WHERE status = 'SENT')::int AS sent,
                count(*) FILTER (WHERE status = 'FAILED')::int AS failed
           FROM trial_engagement_messages
          WHERE subscription_id = ANY($1::uuid[])
          GROUP BY subscription_id`,
        [ids],
      );
    return new Map(rows.map((r) => [r.subscription_id, r]));
  }

  private async ratings(ids: string[]) {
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
