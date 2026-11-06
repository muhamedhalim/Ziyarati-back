import {
  TRIAL_MESSAGE_STAGE,
  TrialMessageStage,
} from '../../entities/SaaS-Core/TrialEngagementMessage';

/**
 * THE one place that decides which free-trial message is due, and when.
 *
 * Pure: no I/O, no clock of its own (every function takes `now`), no
 * framework. The sweep that claims messages, the deliverer that renders them
 * and the admin read model all import from here, so the cadence and the
 * "days left" arithmetic cannot drift between them — and the frontend never
 * recomputes either (it renders what the server returns).
 *
 * ALL ARITHMETIC IS ON UTC INSTANTS (milliseconds since epoch). A trial is
 * `subscriptions.starts_at` → `ends_at`, both timestamptz; nothing here reads
 * a time zone, so DST and the tenant's `default_timezone` cannot move a
 * message. The trial length is whatever the stored row says
 * (`billing.trial_duration_days` at creation time) — nothing is hardcoded.
 *
 * THE SCHEDULE for a trial of length D (S = start, E = end, I = follow-up
 * interval in days, F = `TRIAL_FINAL_WINDOW_DAYS`):
 *
 *   WELCOME    seq 0   due at S
 *   FOLLOW_UP  seq n   due at S + n·I, for n = 1, 2, … while the message falls
 *                      strictly before (E − F days − 1 day), so a follow-up
 *                      never lands inside the final window or the day before it
 *   FINAL      seq 0   due at E − F days, only when D > F
 *
 *   D (days)  I = 4                          what the owner receives
 *   ≤ 3       —                              welcome only
 *   4         d0 W, d1 FINAL                 (D just above F: final comes straight after)
 *   7         d0 W, d4 FINAL
 *   14        d0 W, d4 FU1, d8 FU2, d11 FINAL
 *   30        d0 W, d4 … d24 FU1–FU6, d27 FINAL
 *
 * WHAT IS "DUE" (`computeDueMessage`): of the scheduled messages whose time
 * has passed, only the LATEST is returned — a worker that was down for a week
 * sends one catch-up message, never a burst of stale ones. A WELCOME older than
 * `TRIAL_WELCOME_MAX_AGE_MS` is no longer eligible (so enabling the feature
 * never sends a "welcome" to a clinic already well into its trial), and nothing
 * is due once the trial has ended.
 *
 * What this module deliberately does NOT decide: whether a given trial is
 * eligible at all (status, tenant active, billing mode, the feature switch),
 * who the recipient is, or whether a channel is muted. Those depend on live
 * database state and live in `TrialEngagementService`; this file only answers
 * "given a start and an end, what is the calendar?".
 */

export const DAY_MS = 86_400_000;

/** How long before the trial ends the FINAL message is due. Equal to the existing expiring-soon window (`WARNING_WINDOW_DAYS`). */
export const TRIAL_FINAL_WINDOW_DAYS = 3;

/** A WELCOME is only sent while the trial is at most this old. */
export const TRIAL_WELCOME_MAX_AGE_MS = DAY_MS;

/** A FOLLOW_UP must be due at least this long before the FINAL message. */
export const TRIAL_FOLLOW_UP_FINAL_GUARD_MS = DAY_MS;

/** Bounds of `billing.trial_followup_interval_days` — shared with the settings registry so the two cannot disagree. */
export const TRIAL_FOLLOW_UP_INTERVAL = {
  DEFAULT: 4,
  MIN: 2,
  MAX: 14,
} as const;

export interface TrialWindow {
  startsAt: Date;
  endsAt: Date;
}

export interface TrialScheduleConfig {
  /** Days between follow-ups. Normalised by `normalizeFollowUpIntervalDays`, so a bad stored value degrades to the default instead of breaking the sweep. */
  followUpIntervalDays: number;
}

/** One scheduled message. `(stage, sequence)` plus the subscription is its identity in the ledger. */
export interface TrialMessageSlot {
  stage: TrialMessageStage;
  sequence: number;
  dueAt: Date;
}

/**
 * A usable follow-up interval: an integer within the registry's bounds. The
 * registry validates every write, so this only matters for a hand-edited row
 * or a code path that skipped the validator.
 */
export function normalizeFollowUpIntervalDays(raw: unknown): number {
  const n = typeof raw === 'number' ? raw : Number(raw);
  if (!Number.isFinite(n)) return TRIAL_FOLLOW_UP_INTERVAL.DEFAULT;
  return Math.min(
    TRIAL_FOLLOW_UP_INTERVAL.MAX,
    Math.max(TRIAL_FOLLOW_UP_INTERVAL.MIN, Math.round(n)),
  );
}

function isValidWindow(trial: TrialWindow): boolean {
  const start = trial.startsAt.getTime();
  const end = trial.endsAt.getTime();
  return Number.isFinite(start) && Number.isFinite(end) && end > start;
}

/**
 * Whether this trial gets a FINAL message at all — i.e. it is longer than the
 * final window. The ONE statement of that rule: the schedule below uses it, and
 * so does the lifecycle service, which keeps sending the generic expiring-soon
 * warning for the (very short) trials the engine will not send a FINAL for.
 */
export function hasFinalMessage(trial: TrialWindow): boolean {
  return (
    isValidWindow(trial) &&
    trial.endsAt.getTime() - trial.startsAt.getTime() >
      TRIAL_FINAL_WINDOW_DAYS * DAY_MS
  );
}

/** Length of the trial in whole days, from the stored dates. 0 for an invalid window. */
export function trialDurationDays(trial: TrialWindow): number {
  if (!isValidWindow(trial)) return 0;
  return Math.round(
    (trial.endsAt.getTime() - trial.startsAt.getTime()) / DAY_MS,
  );
}

/**
 * Days left in the trial, rounded UP (a trial with 3 hours left reads "1 day",
 * never "0 days" while still running) and never negative. Same rounding the
 * free-access notices use.
 */
export function daysRemaining(endsAt: Date, now: Date): number {
  const ms = endsAt.getTime() - now.getTime();
  if (!Number.isFinite(ms) || ms <= 0) return 0;
  return Math.ceil(ms / DAY_MS);
}

/** How far through the trial we are, as a whole percentage in 0–100, for the email's progress bar. */
export function elapsedPercent(trial: TrialWindow, now: Date): number {
  if (!isValidWindow(trial)) return 0;
  const start = trial.startsAt.getTime();
  const end = trial.endsAt.getTime();
  const pct = ((now.getTime() - start) / (end - start)) * 100;
  if (!Number.isFinite(pct)) return 0;
  return Math.min(100, Math.max(0, Math.round(pct)));
}

/**
 * The complete schedule for a trial, ascending by `dueAt`. Empty for an
 * invalid window (end not after start).
 */
export function buildTrialSchedule(
  trial: TrialWindow,
  cfg: TrialScheduleConfig,
): TrialMessageSlot[] {
  if (!isValidWindow(trial)) return [];

  const start = trial.startsAt.getTime();
  const end = trial.endsAt.getTime();
  const intervalMs =
    normalizeFollowUpIntervalDays(cfg.followUpIntervalDays) * DAY_MS;
  const finalDue = end - TRIAL_FINAL_WINDOW_DAYS * DAY_MS;
  const hasFinal = hasFinalMessage(trial);
  const followUpsMustPrecede = finalDue - TRIAL_FOLLOW_UP_FINAL_GUARD_MS;

  const slots: TrialMessageSlot[] = [
    {
      stage: TRIAL_MESSAGE_STAGE.WELCOME,
      sequence: 0,
      dueAt: new Date(start),
    },
  ];

  // When there is no FINAL (D ≤ F) `followUpsMustPrecede` is before the start,
  // so no follow-up is generated either: a trial that short gets the welcome only.
  for (let n = 1; start + n * intervalMs < followUpsMustPrecede; n++) {
    slots.push({
      stage: TRIAL_MESSAGE_STAGE.FOLLOW_UP,
      sequence: n,
      dueAt: new Date(start + n * intervalMs),
    });
  }

  if (hasFinal) {
    slots.push({
      stage: TRIAL_MESSAGE_STAGE.FINAL,
      sequence: 0,
      dueAt: new Date(finalDue),
    });
  }

  return slots;
}

/**
 * The single message that is due right now, or `null`. The LATEST scheduled
 * message whose time has passed wins (catch-up sends one, not a burst); a
 * WELCOME past its freshness window is skipped; nothing is due before the trial
 * starts or once it has ended. The caller still has to check the ledger — a
 * message already claimed is returned again here, and the ledger's unique
 * identity is what turns that into a no-op.
 */
export function computeDueMessage(
  trial: TrialWindow,
  now: Date,
  cfg: TrialScheduleConfig,
): TrialMessageSlot | null {
  if (!isValidWindow(trial)) return null;
  const t = now.getTime();
  if (
    !Number.isFinite(t) ||
    t < trial.startsAt.getTime() ||
    t >= trial.endsAt.getTime()
  ) {
    return null;
  }

  let due: TrialMessageSlot | null = null;
  for (const slot of buildTrialSchedule(trial, cfg)) {
    const dueMs = slot.dueAt.getTime();
    if (dueMs > t) break; // schedule is ascending
    if (
      slot.stage === TRIAL_MESSAGE_STAGE.WELCOME &&
      t - dueMs > TRIAL_WELCOME_MAX_AGE_MS
    ) {
      continue;
    }
    due = slot;
  }
  return due;
}

/** The next message still to come (due after `now`, before the trial ends), for the admin "upcoming" column. `null` when none is left. */
export function nextScheduledMessage(
  trial: TrialWindow,
  now: Date,
  cfg: TrialScheduleConfig,
): TrialMessageSlot | null {
  if (!isValidWindow(trial)) return null;
  const t = now.getTime();
  const end = trial.endsAt.getTime();
  for (const slot of buildTrialSchedule(trial, cfg)) {
    const dueMs = slot.dueAt.getTime();
    if (dueMs > t && dueMs < end) return slot;
  }
  return null;
}

/** `STAGE:sequence` — the ledger's per-subscription identity as one comparable string. */
export function slotKey(
  slot: Pick<TrialMessageSlot, 'stage' | 'sequence'>,
): string {
  return `${slot.stage}:${slot.sequence}`;
}
