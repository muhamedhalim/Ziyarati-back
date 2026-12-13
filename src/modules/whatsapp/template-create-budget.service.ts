import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';

import { AppError, ErrorCode } from '../../common/errors';

/** Meta: 100 template creations per hour per WhatsApp Business Account. */
export const META_CREATES_PER_HOUR = 100;
/** The platform's default, below Meta's cap so a clinic keeps some headroom. */
export const DEFAULT_CREATES_PER_HOUR = 60;
const WINDOW_MS = 60 * 60 * 1000;
/** Slack added to "frees at", so a retry lands after the oldest call left the window. */
const FREES_AT_SLACK_MS = 5_000;

export type CreateCallSource = 'single' | 'bulk';

/** `publicContext.reason` of the refusal when the WABA's hourly budget is spent. */
export const CREATE_BUDGET_EXHAUSTED = 'WABA_CREATE_BUDGET_EXHAUSTED';

/**
 * Meta's per-WABA hourly template-CREATE cap, counted in ONE place for every
 * path that creates a template on Meta (single submit, create-and-submit,
 * library bulk run): a rolling hour of rows in `whatsapp_template_create_calls`.
 *
 * `reserve` is atomic per WABA: a transaction-scoped Postgres advisory lock on
 * the WABA serialises check-and-insert across API pods and workers, so two
 * concurrent callers can never both take the last slot. The row is written
 * BEFORE the Meta call, so a call that crashes still counts (Meta may have
 * counted it). Keyed by WABA only — Meta's cap is the WABA's, and a WABA is
 * held by one clinic.
 */
@Injectable()
export class WhatsappTemplateCreateBudgetService {
  private readonly logger = new Logger('WhatsappTemplateCreateBudgetService');

  constructor(
    @InjectDataSource() private readonly dataSource: DataSource,
    private readonly config: ConfigService,
  ) {}

  /** Create calls allowed per WABA per rolling hour; never above Meta's 100. */
  limit(): number {
    const raw = Number(
      this.config.get(
        'WHATSAPP_TEMPLATE_CREATES_PER_HOUR',
        DEFAULT_CREATES_PER_HOUR,
      ),
    );
    return Number.isFinite(raw) && raw >= 1
      ? Math.min(Math.floor(raw), META_CREATES_PER_HOUR)
      : DEFAULT_CREATES_PER_HOUR;
  }

  /**
   * When the WABA has a free slot again: `null` = now. A read, for a caller
   * that would rather wait (a bulk run) than be refused by `reserve`.
   */
  async freeAt(wabaId: string): Promise<Date | null> {
    const rows: Array<{ used: string; oldest: Date | null }> =
      await this.dataSource.query(
        `SELECT count(*) AS "used", min("called_at") AS "oldest"
           FROM "whatsapp_template_create_calls"
          WHERE "waba_id" = $1 AND "called_at" > now() - interval '1 hour'`,
        [wabaId],
      );
    return this.freeAtOf(rows[0]);
  }

  /**
   * Takes one slot of the WABA's hourly budget, or refuses with 429
   * `WABA_CREATE_BUDGET_EXHAUSTED` (`retryAt` = when a slot frees). Must be
   * called immediately before the Meta create call.
   */
  async reserve(
    tenantId: string,
    wabaId: string,
    source: CreateCallSource,
    templateId?: string,
  ): Promise<void> {
    const retryAt = await this.dataSource.transaction(async (m) => {
      await m.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [
        `wa-tpl-create:${wabaId}`,
      ]);
      const rows: Array<{ used: string; oldest: Date | null }> = await m.query(
        `SELECT count(*) AS "used", min("called_at") AS "oldest"
           FROM "whatsapp_template_create_calls"
          WHERE "waba_id" = $1 AND "called_at" > now() - interval '1 hour'`,
        [wabaId],
      );
      const blockedUntil = this.freeAtOf(rows[0]);
      if (blockedUntil) return blockedUntil;
      await m.query(
        `INSERT INTO "whatsapp_template_create_calls" ("tenantId", "waba_id", "source", "template_id")
         VALUES ($1, $2, $3, $4)`,
        [tenantId, wabaId, source, templateId ?? null],
      );
      // Housekeeping under the same lock: rows past the window count for nothing.
      await m.query(
        `DELETE FROM "whatsapp_template_create_calls"
          WHERE "waba_id" = $1 AND "called_at" < now() - interval '2 hours'`,
        [wabaId],
      );
      return null;
    });
    if (!retryAt) return;
    this.logger.warn(
      `Template create refused: waba=${wabaId} (tenant ${tenantId}) spent its ${this.limit()}/hour budget until ${retryAt.toISOString()}`,
    );
    throw new AppError(ErrorCode.RATE_LIMITED, {
      message: `This WhatsApp Business Account reached its limit of ${this.limit()} new templates per hour. Try again after ${retryAt.toISOString()}.`,
      publicContext: {
        reason: CREATE_BUDGET_EXHAUSTED,
        retryAt: retryAt.toISOString(),
        limitPerHour: this.limit(),
      },
    });
  }

  private freeAtOf(
    row: { used: string; oldest: Date | null } | undefined,
  ): Date | null {
    const used = Number(row?.used ?? 0);
    if (used < this.limit()) return null;
    const oldest = row?.oldest ? new Date(row.oldest).getTime() : Date.now();
    return new Date(oldest + WINDOW_MS + FREES_AT_SLACK_MS);
  }
}

/** The `retryAt` of a budget refusal, or `null` when `err` is something else. */
export function createBudgetRetryAt(err: unknown): Date | null {
  const ctx = (err as AppError)?.publicContext as
    | { reason?: unknown; retryAt?: unknown }
    | undefined;
  if (ctx?.reason !== CREATE_BUDGET_EXHAUSTED) return null;
  const at = new Date(String(ctx.retryAt));
  return Number.isNaN(at.getTime()) ? new Date(Date.now() + WINDOW_MS) : at;
}
