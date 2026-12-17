import { QueueState } from '../../entities/enums';

/**
 * Spec 014 (Clinic Platform Completion) — T171 (US10, FR-Q008,
 * data-model.md §1.10). Queue position is DERIVED at read time from a
 * stated ordering policy — `appointment.start_at`, then `arrived_at` — and
 * is never stored on the entity, so nothing needs renumbering when an entry
 * changes state (see `QueueEntry`'s own docblock).
 *
 * Only entries still in the ACTIVE order carry a position: `SKIPPED` has
 * deliberately left the active order until recalled (FR-Q010), and the
 * three terminal states (`COMPLETED`, `NO_SHOW`, `CANCELLED`) have left the
 * queue altogether. Both get `position: null`.
 */
export const ACTIVE_QUEUE_ORDER_STATES: readonly QueueState[] = [
  QueueState.WAITING,
  QueueState.CALLED,
  QueueState.IN_CONSULTATION,
];

export interface OrderableQueueEntry {
  id: string;
  state: QueueState;
  appointmentStartAt: Date;
  /** NULL for a patient skipped before arrival (never in the active order). */
  arrivedAt: Date | null;
  /** Set by Skip: sorts after every entry without it (in-consultation excepted). */
  movedToBackAt?: Date | null;
  /**
   * When the turn concluded (read-only, never written here). Concluded entries
   * sit at the bottom ordered by it, so the latest finisher is last.
   */
  endedAt?: Date | null;
  /** When the consultation started ("Start consultation"): the wait ends here. */
  startedAt?: Date | null;
}

/** Turns that are over: they leave the order and sink to the bottom. */
export const CONCLUDED_QUEUE_STATES: readonly QueueState[] = [
  QueueState.COMPLETED,
  QueueState.NO_SHOW,
  QueueState.CANCELLED,
];

/**
 * Minutes the patient has waited: from check-in until the consultation
 * started. It stops counting at "Start consultation" (and, for a turn that
 * ended without one — a no-show, a swept entry — at the end of the turn), so
 * a patient with the doctor or already gone never shows a growing wait. Only
 * a patient still in the waiting line is measured against `now`.
 */
export function waitingMinutesFor(
  entry: Pick<
    OrderableQueueEntry,
    'state' | 'arrivedAt' | 'startedAt' | 'endedAt'
  >,
  now: Date,
): number {
  if (!entry.arrivedAt) return 0;
  const stillWaiting =
    entry.state !== QueueState.IN_CONSULTATION &&
    !CONCLUDED_QUEUE_STATES.includes(entry.state);
  const stop =
    entry.startedAt ?? (stillWaiting ? now : (entry.endedAt ?? null));
  // A legacy in-consultation/concluded row with no recorded stop time has no
  // measurable end: 0, never a figure that keeps growing.
  if (!stop) return 0;
  return Math.max(
    0,
    Math.round((stop.getTime() - entry.arrivedAt.getTime()) / 60_000),
  );
}

/**
 * Display tier. The patient being seen right now is always on top, the rest of
 * the live line follows, anything neither live nor over (a legacy SKIPPED row)
 * comes next, and concluded turns close the list. Derived at read time only —
 * a status change re-sorts the very next read, nothing is stored or renumbered.
 */
function tier(state: QueueState): number {
  if (state === QueueState.IN_CONSULTATION) return 0;
  if (ACTIVE_QUEUE_ORDER_STATES.includes(state)) return 1;
  if (CONCLUDED_QUEUE_STATES.includes(state)) return 3;
  return 2;
}

export interface OrderedQueueEntry<T extends OrderableQueueEntry> {
  entry: T;
  /** 1-based position within the active order; `null` when not in it. */
  position: number | null;
  waitingMinutes: number;
}

/**
 * Orders `entries` by `appointmentStartAt` then `arrivedAt` (a stable,
 * deterministic id tiebreak for entries sharing both), and assigns each
 * entry still in the active order (see `ACTIVE_QUEUE_ORDER_STATES`) the next
 * 1-based position in that order. `waitingMinutes` is check-in → consultation
 * start (see {@link waitingMinutesFor}); only a patient still waiting is
 * measured against `now`.
 */
export function orderQueueEntries<T extends OrderableQueueEntry>(
  entries: T[],
  now: Date = new Date(),
): OrderedQueueEntry<T>[] {
  const backAt = (e: OrderableQueueEntry): number | null =>
    e.state !== QueueState.IN_CONSULTATION && e.movedToBackAt
      ? e.movedToBackAt.getTime()
      : null;
  const sorted = [...entries].sort((a, b) => {
    const ta = tier(a.state);
    const tb = tier(b.state);
    if (ta !== tb) return ta - tb;
    if (ta === 3) {
      const ea = (a.endedAt ?? a.appointmentStartAt).getTime();
      const eb = (b.endedAt ?? b.appointmentStartAt).getTime();
      if (ea !== eb) return ea - eb;
    }
    const ba = backAt(a);
    const bb = backAt(b);
    if ((ba === null) !== (bb === null)) return ba === null ? -1 : 1;
    if (ba !== null && bb !== null && ba !== bb) return ba - bb;
    const startDiff =
      a.appointmentStartAt.getTime() - b.appointmentStartAt.getTime();
    if (startDiff !== 0) return startDiff;
    const arrivedDiff =
      (a.arrivedAt?.getTime() ?? Infinity) -
      (b.arrivedAt?.getTime() ?? Infinity);
    if (arrivedDiff !== 0) return arrivedDiff;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });

  let position = 0;
  return sorted.map((entry) => {
    const inActiveOrder = ACTIVE_QUEUE_ORDER_STATES.includes(entry.state);
    const waitingMinutes = waitingMinutesFor(entry, now);
    return {
      entry,
      position: inActiveOrder ? ++position : null,
      waitingMinutes,
    };
  });
}
