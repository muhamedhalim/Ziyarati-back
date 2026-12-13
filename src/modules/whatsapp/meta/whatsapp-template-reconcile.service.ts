import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { IsNull, Not, Repository } from 'typeorm';

import { AppError } from '../../../common/errors';
import { WhatsappAccount } from '../../../entities/WhatsApp/WhatsappAccount';
import { QueueService } from '../../../queue/queue.service';
import { WHATSAPP_CONNECTION_STATUS } from '../whatsapp.constants';
import { WhatsappTemplateSyncService } from './whatsapp-template-sync.service';

/** Gap between two WABA syncs of one sweep, so Meta sees a trickle, not a burst. */
const STAGGER_MS = 3_000;

/**
 * Scheduled reconciliation of template state with Meta (audit Phase 4).
 *
 * Webhooks are the fast path, but they can be lost (a subscription missing on
 * the app, an outage longer than Meta's 7-day retry, a field this platform did
 * not yet handle). Once a day every connected WABA is pulled in full through
 * the ordinary `syncAccount` — the same ordered, Meta-wins write path — so a
 * lost event is corrected within a day.
 *
 * The sweep itself (SYSTEM job) only FANS OUT: one tenant job per WABA, which
 * runs under that tenant's context and the worker's entitlement check (a
 * suspended clinic or one without WhatsApp is not synced). Read-only toward
 * Meta: a GET of the WABA's templates.
 */
@Injectable()
export class WhatsappTemplateReconcileService {
  private readonly logger = new Logger('WhatsappTemplateReconcileService');

  constructor(
    @InjectRepository(WhatsappAccount)
    private readonly accounts: Repository<WhatsappAccount>,
    private readonly sync: WhatsappTemplateSyncService,
    private readonly queue: QueueService,
  ) {}

  /** SYSTEM sweep: one sync job per (clinic, WABA). Returns how many were queued. */
  async fanOut(now = new Date()): Promise<number> {
    const rows = await this.accounts.find({
      where: {
        deleted_at: IsNull(),
        is_active: true,
        connection_status: WHATSAPP_CONNECTION_STATUS.CONNECTED,
        waba_id: Not(IsNull()),
      },
      relations: { tenant: true },
      order: { is_default: 'DESC', created_at: 'ASC' },
    });
    // One account per (tenant, WABA): the sync reads the whole WABA anyway.
    const picked = new Map<string, WhatsappAccount>();
    for (const r of rows) {
      const tenantId = r.tenant?.id;
      if (!tenantId || !r.waba_id) continue;
      const key = `${tenantId}|${r.waba_id}`;
      if (!picked.has(key)) picked.set(key, r);
    }

    const day = now.toISOString().slice(0, 10);
    let queued = 0;
    for (const account of picked.values()) {
      try {
        await this.queue.enqueueWhatsappTemplateSync(
          { tenantId: account.tenant.id, accountId: account.id },
          {
            // One per account per day: a re-fired sweep does not double it.
            jobId: `wa-tpl-sync-${account.id}-${day}`,
            delay: queued * STAGGER_MS,
          },
        );
        queued++;
      } catch (err) {
        this.logger.warn(
          `Could not queue template sync for account ${account.id}: ${(err as Error)?.message}`,
        );
      }
    }
    this.logger.log(`Template reconciliation queued for ${queued} WABA(s)`);
    return queued;
  }

  /**
   * TENANT job: full pull of one WABA. An expected refusal (token expired,
   * access revoked, no WABA) is already recorded on the account by the sync
   * and is not retried — retrying cannot fix it until the clinic reconnects.
   */
  async syncOne(
    tenantId: string,
    accountId: string,
  ): Promise<{ synced: boolean; reason?: string }> {
    try {
      const res = await this.sync.syncAccount(tenantId, accountId);
      return { synced: true, reason: `fetched=${res.fetched}` };
    } catch (err) {
      // A Meta refusal (expired token, revoked access, throttled) is an
      // AppError 4xx: the next daily run is the retry. Anything else (DB,
      // network) is rethrown so BullMQ retries it.
      const status = err instanceof AppError ? err.statusCode : undefined;
      if (status && status >= 400 && status < 500) {
        this.logger.warn(
          `Scheduled template sync for account ${accountId} (tenant ${tenantId}) refused: ${(err as Error)?.message}`,
        );
        return { synced: false, reason: 'refused' };
      }
      throw err;
    }
  }
}
