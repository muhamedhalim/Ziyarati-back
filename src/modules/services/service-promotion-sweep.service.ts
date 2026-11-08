import { Injectable, Logger } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { DataSource } from 'typeorm';

/** Emitted once per ended promotion, after the claim commits. */
export const SERVICE_PROMOTION_EVENT = {
  ENDED: 'service.promotion.ended',
} as const;

export class ServicePromotionEndedEvent {
  constructor(
    public readonly tenantId: string,
    public readonly serviceId: string,
    public readonly promoPrice: number,
    public readonly endedAt: Date,
  ) {}
}

export interface PromotionSweepResult {
  claimed: number;
}

/** Upper bound per run; the next tick picks up the rest. */
const SWEEP_BATCH = 500;

/**
 * Promotion-boundary sweep — SIDE EFFECTS ONLY.
 *
 * The price itself never depends on this job: `resolveEffectivePrice` derives
 * it from the current instant on every read and booking, so an offer starts
 * and ends exactly on time even if this sweep is late, down or duplicated.
 *
 * What it does: claims every promotion whose window has ended and that has not
 * been claimed yet (`promo_ended_processed_at IS NULL`), stamps the claim, and
 * emits `service.promotion.ended` per claimed row.
 *
 * Idempotent and single-shot per boundary without a lock: the claim is one
 * `UPDATE … WHERE promo_ended_processed_at IS NULL … RETURNING`, so two
 * workers running at once can never both claim the same row, and a re-run
 * finds nothing. Moving a promotion's window clears the marker (ServiceService),
 * which re-arms the sweep for the new end. Neither `base_price` nor the offer
 * columns are modified — an expired offer stays on record.
 */
@Injectable()
export class ServicePromotionSweepService {
  private readonly logger = new Logger('ServicePromotionSweep');

  constructor(
    private readonly dataSource: DataSource,
    private readonly emitter: EventEmitter2,
  ) {}

  async sweep(now: Date = new Date()): Promise<PromotionSweepResult> {
    const rows: {
      id: string;
      tenantId: string;
      promo_price: string;
      promo_ends_at: Date;
    }[] = await this.dataSource.query(
      `UPDATE "services" s
          SET "promo_ended_processed_at" = $1
        WHERE s."id" IN (
                SELECT "id" FROM "services"
                 WHERE "promo_ends_at" IS NOT NULL
                   AND "promo_ends_at" <= $1
                   AND "promo_ended_processed_at" IS NULL
                 ORDER BY "promo_ends_at"
                 LIMIT ${SWEEP_BATCH}
                 FOR UPDATE SKIP LOCKED)
          AND s."promo_ended_processed_at" IS NULL
      RETURNING s."id", s."tenantId", s."promo_price", s."promo_ends_at"`,
      [now],
    );
    const claimed = Array.isArray(rows[0]) ? (rows[0] as typeof rows) : rows;
    for (const r of claimed) {
      this.emitter.emit(
        SERVICE_PROMOTION_EVENT.ENDED,
        new ServicePromotionEndedEvent(
          r.tenantId,
          r.id,
          Number(r.promo_price),
          new Date(r.promo_ends_at),
        ),
      );
    }
    if (claimed.length > 0) {
      this.logger.log(
        `promotion sweep: ${claimed.length} ended promotion(s) claimed`,
      );
    }
    return { claimed: claimed.length };
  }
}
