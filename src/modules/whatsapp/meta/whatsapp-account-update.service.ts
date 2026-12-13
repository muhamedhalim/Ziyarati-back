import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { IsNull, Repository } from 'typeorm';

import { WhatsappAccount } from '../../../entities/WhatsApp/WhatsappAccount';

/** The parts of an `account_update` webhook change this platform keeps. */
export interface AccountUpdateEvent {
  wabaId: string;
  /** `entry.time`, Unix seconds — inside the signed body. */
  eventTime: number;
  event?: string;
  value: Record<string, unknown>;
}

export type AccountUpdateOutcome =
  | { applied: true; rows: number }
  | { applied: false; reason: 'unknown-waba' | 'stale' | 'ignored' };

/** `account_update` events that change state this platform shows. */
const HANDLED = new Set([
  'ACCOUNT_RESTRICTION',
  'ACCOUNT_VIOLATION',
  'DISABLED_UPDATE',
]);

/**
 * Each event kind is ordered on its OWN clock: a restriction, a violation and
 * a ban are independent facts, so a late but valid event of one kind must not
 * be dropped because a newer event of another kind arrived first.
 */
const CLOCK: Record<
  string,
  'meta_restriction_event_at' | 'meta_violation_event_at' | 'meta_ban_event_at'
> = {
  ACCOUNT_RESTRICTION: 'meta_restriction_event_at',
  ACCOUNT_VIOLATION: 'meta_violation_event_at',
  DISABLED_UPDATE: 'meta_ban_event_at',
};

/** The ordering guard per clock — FIXED SQL, nothing interpolated. */
const CLOCK_GUARD: Record<(typeof CLOCK)[string], string> = {
  meta_restriction_event_at:
    '("meta_restriction_event_at" IS NULL OR "meta_restriction_event_at" <= :at)',
  meta_violation_event_at:
    '("meta_violation_event_at" IS NULL OR "meta_violation_event_at" <= :at)',
  meta_ban_event_at:
    '("meta_ban_event_at" IS NULL OR "meta_ban_event_at" <= :at)',
};

const str = (v: unknown, max: number): string | null =>
  typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : null;

/**
 * Mirrors Meta's restrictions, violations and ban state of a clinic's WABA
 * (webhook field `account_update`) onto its account rows, so the clinic sees
 * WHY Meta refuses its messages instead of only the refusals.
 *
 * Meta enforces these itself; nothing here blocks a send. Scoped to the ONE
 * tenant the event row was resolved to (one WABA per clinic) and to that
 * tenant's live accounts on the WABA; ordered by the event's signed time, per
 * event kind, so a redelivered or late event never overwrites a newer one of
 * the SAME kind (and is never dropped because of a newer one of another kind).
 */
@Injectable()
export class WhatsappAccountUpdateService {
  private readonly logger = new Logger('WhatsappAccountUpdateService');

  constructor(
    @InjectRepository(WhatsappAccount)
    private readonly accounts: Repository<WhatsappAccount>,
  ) {}

  async apply(
    tenantId: string,
    ev: AccountUpdateEvent,
  ): Promise<AccountUpdateOutcome> {
    const event = ev.event?.toUpperCase();
    if (!event || !HANDLED.has(event)) {
      return { applied: false, reason: 'ignored' };
    }
    const rows = await this.accounts.find({
      where: {
        tenant: { id: tenantId },
        waba_id: ev.wabaId,
        deleted_at: IsNull(),
      },
      select: { id: true },
    });
    if (rows.length === 0) return { applied: false, reason: 'unknown-waba' };

    const patch = this.patchFor(event, ev.value);
    if (!patch) return { applied: false, reason: 'ignored' };

    const at = new Date(ev.eventTime * 1000);
    const clock = CLOCK[event];
    const res = await this.accounts
      .createQueryBuilder()
      .update(WhatsappAccount)
      .set({
        ...patch,
        [clock]: at,
        // "Newest event of any kind" — never moved back by a late one.
        meta_account_event_at: () =>
          'GREATEST(COALESCE("meta_account_event_at", :at), :at)',
      } as never)
      .where('id IN (:...ids)', { ids: rows.map((r) => r.id) })
      .andWhere(CLOCK_GUARD[clock], { at })
      .setParameter('at', at)
      .execute();
    const applied = res.affected ?? 0;
    if (applied === 0) return { applied: false, reason: 'stale' };
    // Ids and kinds only — never the payload.
    this.logger.warn(
      `Meta ${event} on waba=${ev.wabaId} (tenant ${tenantId}): ${JSON.stringify(patch)}`,
    );
    return { applied: true, rows: applied };
  }

  private patchFor(
    event: string,
    value: Record<string, unknown>,
  ): Partial<WhatsappAccount> | null {
    switch (event) {
      case 'ACCOUNT_RESTRICTION': {
        const list = Array.isArray(value.restriction_info)
          ? (value.restriction_info as Array<Record<string, unknown>>)
          : [];
        // An empty list is Meta lifting every restriction.
        return {
          meta_restrictions: list
            .map((r) => {
              const type = str(r?.restriction_type, 80);
              if (!type) return null;
              const exp = Number(r?.expiration);
              const remediation = str(r?.remediation, 500);
              return {
                type,
                expiresAt:
                  Number.isFinite(exp) && exp > 0
                    ? new Date(exp * 1000).toISOString()
                    : null,
                ...(remediation ? { remediation } : {}),
              };
            })
            .filter((r): r is NonNullable<typeof r> => r !== null),
        };
      }
      case 'ACCOUNT_VIOLATION': {
        const info = value.violation_info as
          | Record<string, unknown>
          | undefined;
        const type = str(info?.violation_type, 100);
        return type ? { meta_violation_type: type } : null;
      }
      case 'DISABLED_UPDATE': {
        const ban = value.ban_info as Record<string, unknown> | undefined;
        const rawState = Array.isArray(ban?.waba_ban_state)
          ? (ban?.waba_ban_state as unknown[])[0]
          : ban?.waba_ban_state;
        const state = str(rawState, 30);
        if (!state) return null;
        return {
          meta_ban_state: state.toUpperCase(),
          meta_ban_date: str(ban?.waba_ban_date, 50),
        };
      }
      default:
        return null;
    }
  }
}
