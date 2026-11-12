import {
  TRIAL_MESSAGE_STAGE,
  TrialMessageStage,
} from '../../entities/SaaS-Core/TrialEngagementMessage';
import { DAY_MS, TrialWindow } from './trial-engagement.schedule';

/**
 * THE one place that decides which message a clinic's AUTOMATIC trial
 * (`tenants.trial_started_at` → `trial_ends_at`) is owed, and when. Owner
 * decision D4 (subscription audit 2026-11-11):
 *
 *   WELCOME   at the start  (one message: "welcome — your free trial has
 *                            started", sent at the clinic's first approval)
 *   DAY_7     start + 7 days
 *   DAY_10    start + 10 days
 *   DAY_13    start + 13 days
 *   ENDED     at the end    ("your trial has ended — subscribe now")
 *
 * Pure like `trial-engagement.schedule.ts`: no I/O, no clock of its own, every
 * arithmetic step on UTC instants. The reminder days are FIXED days from the
 * start (the owner's wording), not a fraction of the length; the copy shows the
 * REAL days remaining, so a trial the super admin configured at 30 days still
 * reads truthfully. A reminder is only scheduled while it falls strictly before
 * the end, so a trial shorter than 14 days simply gets fewer of them.
 *
 * The plan-trial schedule (welcome / follow-ups / final, driven by a
 * subscription row) is a separate, untouched module.
 */

/** Days after the start at which a reminder is due, in order. */
export const WINDOW_REMINDER_DAYS = [7, 10, 13] as const;

const REMINDER_STAGE: Record<number, TrialMessageStage> = {
  7: TRIAL_MESSAGE_STAGE.DAY_7,
  10: TRIAL_MESSAGE_STAGE.DAY_10,
  13: TRIAL_MESSAGE_STAGE.DAY_13,
};

/**
 * How long after its due time a message is still worth sending. A reminder is
 * about "N days left", so after a day it is stale; the ENDED notice stays
 * relevant for as long as the clinic is locked, so it gets a week. Past this the
 * message is recorded as CANCELLED / MISSED — never silently dropped.
 */
export const WINDOW_MESSAGE_MAX_AGE_MS = DAY_MS;
export const WINDOW_ENDED_MAX_AGE_MS = 7 * DAY_MS;

/** An ENDED message is looked for (and an ended window kept in the sweep) this long after the end. */
export const WINDOW_SWEEP_HORIZON_MS = WINDOW_ENDED_MAX_AGE_MS;

export interface WindowSlot {
  stage: TrialMessageStage;
  /** Always 0 — one message per stage per clinic trial. */
  sequence: number;
  dueAt: Date;
}

export type WindowSlotAction = 'send' | 'missed';

export interface ClassifiedSlot {
  slot: WindowSlot;
  /** `send`: claim it and deliver. `missed`: too old — record it CANCELLED so it is never silently skipped. */
  action: WindowSlotAction;
}

function isValidWindow(w: TrialWindow): boolean {
  const a = w.startsAt.getTime();
  const b = w.endsAt.getTime();
  return Number.isFinite(a) && Number.isFinite(b) && b > a;
}

/** The complete schedule of a clinic trial, ascending by `dueAt`. Empty for an invalid window. */
export function buildWindowSchedule(w: TrialWindow): WindowSlot[] {
  if (!isValidWindow(w)) return [];
  const start = w.startsAt.getTime();
  const end = w.endsAt.getTime();

  const slots: WindowSlot[] = [
    { stage: TRIAL_MESSAGE_STAGE.WELCOME, sequence: 0, dueAt: new Date(start) },
  ];
  for (const day of WINDOW_REMINDER_DAYS) {
    const due = start + day * DAY_MS;
    if (due < end) {
      slots.push({
        stage: REMINDER_STAGE[day],
        sequence: 0,
        dueAt: new Date(due),
      });
    }
  }
  slots.push({
    stage: TRIAL_MESSAGE_STAGE.ENDED,
    sequence: 0,
    dueAt: new Date(end),
  });
  return slots;
}

/**
 * Every slot whose time has come, each marked `send` (fresh enough) or `missed`
 * (older than its max age). The caller still consults the ledger — a slot it
 * already holds is returned again here and the ledger's unique identity turns
 * that into a no-op.
 *
 * Unlike the plan-trial schedule this returns ALL due slots, not just the
 * latest: the worker being down must leave an auditable trace of what was NOT
 * sent, and the max-age rule (not "only the latest") is what prevents a burst.
 */
export function classifyDueSlots(w: TrialWindow, now: Date): ClassifiedSlot[] {
  const t = now.getTime();
  if (!Number.isFinite(t)) return [];
  const out: ClassifiedSlot[] = [];
  for (const slot of buildWindowSchedule(w)) {
    const dueMs = slot.dueAt.getTime();
    if (dueMs > t) break; // ascending
    const isEnded = slot.stage === TRIAL_MESSAGE_STAGE.ENDED;
    const maxAge = isEnded ? WINDOW_ENDED_MAX_AGE_MS : WINDOW_MESSAGE_MAX_AGE_MS;
    // A "before it ends" message can never be sent once the trial is over, however
    // fresh: it would be claimed only to be cancelled at delivery.
    const stillTrue = isEnded || t < w.endsAt.getTime();
    out.push({
      slot,
      action: stillTrue && t - dueMs <= maxAge ? 'send' : 'missed',
    });
  }
  return out;
}

/** The next scheduled message after `now`, for the admin "upcoming" column. `null` when none is left. */
export function nextWindowSlot(w: TrialWindow, now: Date): WindowSlot | null {
  const t = now.getTime();
  return buildWindowSchedule(w).find((s) => s.dueAt.getTime() > t) ?? null;
}
