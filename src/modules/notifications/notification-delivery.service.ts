import { Injectable, Logger, Optional } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, IsNull, Not, Repository } from 'typeorm';

import { NotificationLog } from '../../entities/Notifications/NotificationLog';
import { ScheduledNotification } from '../../entities/Notifications/ScheduledNotification';
import { scrubFailureReason } from '../../common/utils/log-scrubber.util';
import { DELIVERY_STATUS, DeliveryStatus } from './notification.constants';

export type DeliveryEvent = DeliveryStatus;

export type DeliveryResultOut =
  | { updated: true; delivery: DeliveryStatus }
  | { updated: false; reason: string };

/**
 * Applies provider delivery callbacks to the recipient's `delivery_status` axis.
 *
 * Matched by the UNIQUE `provider_ref` (so it is inherently tenant-correct — the
 * row carries its own tenant). FORWARD-ONLY (NONE < ACCEPTED < DELIVERED < READ)
 * via conditional UPDATEs, so out-of-order / duplicate / at-least-once webhooks
 * can never downgrade state or double-apply. The worker owns `status`; this owns
 * `delivery_status` — they never write the same column.
 */
@Injectable()
export class NotificationDeliveryService {
  private readonly logger = new Logger(NotificationDeliveryService.name);

  constructor(
    @InjectRepository(ScheduledNotification)
    private readonly scheduled: Repository<ScheduledNotification>,
    // Optional: the per-attempt log row's receipts (MSG-11). Without it only
    // the notification's own `delivery_status` moves, as before.
    @Optional()
    @InjectRepository(NotificationLog)
    private readonly logs?: Repository<NotificationLog>,
  ) {}

  /**
   * `opts.tenantId` (the webhook event's own resolved tenant) confines the write
   * to that clinic's rows; the legacy status-only webhook passes none and keeps
   * the global `provider_ref` match. `errorCode`/`errorTitle` are Meta's reason
   * for an asynchronous failure, kept on `failure_reason` (scrubbed).
   */
  async recordDelivery(
    providerRef: string,
    event: DeliveryEvent,
    opts: { tenantId?: string; errorCode?: number; errorTitle?: string } = {},
  ): Promise<DeliveryResultOut> {
    if (!providerRef) return { updated: false, reason: 'missing-provider-ref' };
    const scope = opts.tenantId ? { tenant: { id: opts.tenantId } } : {};
    const logUpdated = await this.recordOnAttemptLog(providerRef, event, opts);

    if (event === DELIVERY_STATUS.FAILED) {
      const reason =
        opts.errorCode !== undefined || opts.errorTitle
          ? scrubFailureReason(
              `META_DELIVERY_FAILED${opts.errorCode !== undefined ? ` ${opts.errorCode}` : ''}${opts.errorTitle ? `: ${opts.errorTitle}` : ''}`,
            )
          : undefined;
      const res = await this.scheduled.update(
        {
          provider_ref: providerRef,
          // IDM-13: a failure report that arrives AFTER delivered / read is stale
          // or out of order - it must not erase a confirmed delivery.
          delivery_status: Not(
            In([
              DELIVERY_STATUS.FAILED,
              DELIVERY_STATUS.DELIVERED,
              DELIVERY_STATUS.READ,
            ]),
          ),
          ...scope,
        },
        {
          delivery_status: DELIVERY_STATUS.FAILED,
          ...(reason ? { failure_reason: reason } : {}),
        },
      );
      return (res.affected ?? 0) > 0 || logUpdated
        ? { updated: true, delivery: DELIVERY_STATUS.FAILED }
        : { updated: false, reason: 'not-found-or-already-failed' };
    }

    const target = this.rank(event);
    if (target < 0) return { updated: false, reason: 'unknown-event' };

    let updated = false;
    if (target >= 1) {
      const r = await this.scheduled.update(
        {
          provider_ref: providerRef,
          delivery_status: DELIVERY_STATUS.NONE,
          ...scope,
        },
        { delivery_status: DELIVERY_STATUS.ACCEPTED },
      );
      updated ||= (r.affected ?? 0) > 0;
    }
    if (target >= 2) {
      const r = await this.scheduled.update(
        {
          provider_ref: providerRef,
          delivery_status: In([DELIVERY_STATUS.NONE, DELIVERY_STATUS.ACCEPTED]),
          ...scope,
        },
        {
          delivery_status: DELIVERY_STATUS.DELIVERED,
          delivered_at: new Date(),
        },
      );
      updated ||= (r.affected ?? 0) > 0;
    }
    if (target >= 3) {
      const r = await this.scheduled.update(
        {
          provider_ref: providerRef,
          delivery_status: In([
            DELIVERY_STATUS.NONE,
            DELIVERY_STATUS.ACCEPTED,
            DELIVERY_STATUS.DELIVERED,
          ]),
          ...scope,
        },
        { delivery_status: DELIVERY_STATUS.READ },
      );
      updated ||= (r.affected ?? 0) > 0;
    }

    if (!updated && logUpdated) return { updated: true, delivery: event };
    if (!updated) {
      // Either no such provider_ref, or already at/ahead of this state.
      const exists = await this.scheduled.exists({
        where: { provider_ref: providerRef, ...scope },
      });
      return {
        updated: false,
        reason: exists ? 'no-forward-transition' : 'recipient-not-found',
      };
    }
    return { updated: true, delivery: event };
  }

  /**
   * The same receipt on the attempt's own `notification_logs` row — the only
   * delivery record an ad-hoc send (manual, campaign-less template send) has.
   * Forward-only like the notification's axis; every step keeps its time and
   * an asynchronous failure keeps Meta's reason in `delivery_error`, apart from
   * the send-time `error_message`. Best effort: a failure here never blocks the
   * notification's own update.
   */
  private async recordOnAttemptLog(
    providerRef: string,
    event: DeliveryEvent,
    opts: { tenantId?: string; errorCode?: number; errorTitle?: string },
  ): Promise<boolean> {
    if (!this.logs) return false;
    const base = {
      provider_ref: providerRef,
      ...(opts.tenantId ? { tenant: { id: opts.tenantId } } : {}),
    };
    const now = new Date();
    const notYet = (states: DeliveryStatus[]) => [
      { ...base, delivery_status: IsNull() },
      ...(states.length ? [{ ...base, delivery_status: In(states) }] : []),
    ];
    try {
      let affected = 0;
      const run = async (
        where: ReturnType<typeof notYet>,
        set: Partial<NotificationLog>,
      ) => {
        for (const w of where) {
          const r = await this.logs!.update(w, set);
          affected += r.affected ?? 0;
        }
      };
      switch (event) {
        case DELIVERY_STATUS.ACCEPTED:
          await run(notYet([]), { delivery_status: DELIVERY_STATUS.ACCEPTED });
          break;
        case DELIVERY_STATUS.DELIVERED:
          await run(notYet([DELIVERY_STATUS.ACCEPTED]), {
            delivery_status: DELIVERY_STATUS.DELIVERED,
            delivered_at: now,
          });
          break;
        case DELIVERY_STATUS.READ: {
          // A "read" that arrives before (or without) its "delivered" still
          // implies delivery; the earlier time is kept when there is one.
          await run(notYet([DELIVERY_STATUS.ACCEPTED]), {
            delivery_status: DELIVERY_STATUS.READ,
            delivered_at: now,
            read_at: now,
          });
          await run(
            [{ ...base, delivery_status: In([DELIVERY_STATUS.DELIVERED]) }],
            {
              delivery_status: DELIVERY_STATUS.READ,
              read_at: now,
            },
          );
          break;
        }
        case DELIVERY_STATUS.FAILED: {
          const reason =
            opts.errorCode !== undefined || opts.errorTitle
              ? scrubFailureReason(
                  `META_DELIVERY_FAILED${opts.errorCode !== undefined ? ` ${opts.errorCode}` : ''}${opts.errorTitle ? `: ${opts.errorTitle}` : ''}`,
                )
              : 'META_DELIVERY_FAILED';
          // IDM-13: only from "nothing yet" / ACCEPTED - never over DELIVERED / READ.
          await run(notYet([DELIVERY_STATUS.ACCEPTED]), {
            delivery_status: DELIVERY_STATUS.FAILED,
            delivery_error: reason,
          });
          break;
        }
        default:
          return false;
      }
      return affected > 0;
    } catch (err) {
      this.logger.warn(
        `Could not record ${event} on the attempt log for ${providerRef}: ${(err as Error)?.message}`,
      );
      return false;
    }
  }

  private rank(d: DeliveryStatus): number {
    switch (d) {
      case DELIVERY_STATUS.NONE:
        return 0;
      case DELIVERY_STATUS.ACCEPTED:
        return 1;
      case DELIVERY_STATUS.DELIVERED:
        return 2;
      case DELIVERY_STATUS.READ:
        return 3;
      default:
        return -1;
    }
  }
}
