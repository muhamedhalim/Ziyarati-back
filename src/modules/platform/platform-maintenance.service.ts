import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';

import { OutboxJob } from '../../entities/Campaigns/OutboxJob';
import { OutboxStatus } from '../../entities/enums';
import { ApiLog } from '../../entities/System/ApiLog';
import { WebhookLog } from '../../entities/System/WebhookLog';

/** Batches per table per run. 40 x 5,000 = 200k rows a night, bounded so one run can never hold the pool for long. */
const MAX_PASSES_PER_TABLE = 40;

export interface PurgeResult {
  apiLogs: number;
  webhookLogs: number;
  outboxJobs: number;
}

/**
 * Retention for the high-volume append-only tables. Run by a repeatable worker job
 * (platform.logCleanup) so `api_logs`, `webhook_logs` and `outbox_jobs` cannot grow unbounded at
 * millions/tens-of-millions of rows. Deletes in capped batches to keep each statement cheap and avoid
 * long locks, and repeats a table until it is caught up (GAP-25: a single 5,000-row batch a day could
 * never keep up with a busy platform).
 *
 * Only PUBLISHED outbox rows are ever deleted. PENDING / PUBLISHING / FAILED rows are promised work
 * and are never touched. The `dedupe_key` of a deleted row is free to be used again, so the retention
 * must be much longer than the longest delivery retry window (default 14 days).
 */
@Injectable()
export class PlatformMaintenanceService {
  private readonly logger = new Logger('PlatformMaintenance');
  private readonly apiLogDays: number;
  private readonly webhookLogDays: number;
  private readonly outboxDays: number;

  constructor(
    @InjectRepository(ApiLog) private readonly apiLogs: Repository<ApiLog>,
    @InjectRepository(WebhookLog) private readonly webhookLogs: Repository<WebhookLog>,
    @InjectRepository(OutboxJob) private readonly outbox: Repository<OutboxJob>,
    config: ConfigService,
  ) {
    this.apiLogDays = Number(config.get<string>('PLATFORM_API_LOG_RETENTION_DAYS') ?? '30');
    this.webhookLogDays = Number(config.get<string>('PLATFORM_WEBHOOK_LOG_RETENTION_DAYS') ?? '90');
    this.outboxDays = Number(config.get<string>('OUTBOX_PUBLISHED_RETENTION_DAYS') ?? '14');
  }

  async purgeOldLogs(batch = 5000): Promise<PurgeResult> {
    const apiPurged = await this.purgeAll(this.apiLogs, 'api_logs', 'created_at', this.apiLogDays, batch);
    const webhookPurged = await this.purgeAll(this.webhookLogs, 'webhook_logs', 'created_at', this.webhookLogDays, batch);
    const outboxPurged = await this.purgeAll(
      this.outbox,
      'outbox_jobs',
      'published_at',
      this.outboxDays,
      batch,
      `status = '${OutboxStatus.PUBLISHED}'`,
    );
    if (apiPurged || webhookPurged || outboxPurged) {
      this.logger.log(
        `retention purge: api_logs=${apiPurged} webhook_logs=${webhookPurged} outbox_jobs=${outboxPurged}`,
      );
    }
    return { apiLogs: apiPurged, webhookLogs: webhookPurged, outboxJobs: outboxPurged };
  }

  /** Repeats one batch at a time until a batch comes back short, or the per-run cap is reached. */
  private async purgeAll(
    repo: Repository<ApiLog | WebhookLog | OutboxJob>,
    table: string,
    column: string,
    days: number,
    batch: number,
    extraWhere?: string,
  ): Promise<number> {
    let total = 0;
    for (let pass = 0; pass < MAX_PASSES_PER_TABLE; pass++) {
      const n = await this.purgeBatch(repo, table, column, days, batch, extraWhere);
      total += n;
      if (n < batch) break;
    }
    return total;
  }

  private async purgeBatch(
    repo: Repository<ApiLog | WebhookLog | OutboxJob>,
    table: string,
    column: string,
    days: number,
    batch: number,
    extraWhere?: string,
  ): Promise<number> {
    const cutoff = new Date(Date.now() - days * 24 * 3600 * 1000);
    const filter = extraWhere ? ` AND ${extraWhere}` : '';
    const res = await repo
      .createQueryBuilder()
      .delete()
      .where(
        `id IN (SELECT id FROM ${table} WHERE ${column} < :cutoff${filter} ORDER BY ${column} ASC LIMIT :batch)`,
      )
      .setParameters({ cutoff, batch })
      .execute();
    return res.affected ?? 0;
  }
}
