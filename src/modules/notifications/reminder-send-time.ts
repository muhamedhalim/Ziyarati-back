/**
 * WhatsApp journey audit, gap 10 — quiet hours for Settings -> Reminders.
 *
 * Settings reminders used to fire at exactly `start_at - lead`, at any hour (a
 * 1-hour reminder for an 08:00 visit at 07:00, a 3-hour one at 05:00), while
 * the ready-made library rules already move into a clinic-local send window.
 * Both now use the same window and the same `shiftIntoWindow`:
 *
 *  - inside 09:00–21:00 clinic time -> unchanged;
 *  - outside -> the next opening, unless that is at or after the appointment,
 *    in which case the last minute of the window before it (20:59 the evening
 *    before).
 *
 * Pure and dependency-light: the scheduler, the reschedule listener and the
 * dispatcher's drift check must all compute the SAME instant, or the
 * dispatcher would "correct" a shifted row back to the raw time.
 */
import {
  DEFAULT_SEND_WINDOW,
  SendWindow,
  shiftIntoWindow,
} from './rule-library/send-window.util';

/** Same default window as the library rules (09:00 up to 21:00, clinic time). */
export const SETTINGS_REMINDER_SEND_WINDOW: SendWindow = DEFAULT_SEND_WINDOW;

/**
 * Two reminders for one appointment closer together than this are one too
 * many: only happens when quiet hours push two lead times into the same slot
 * (unshifted, the supported leads 1440/180/60 are at least 2 hours apart).
 */
export const MIN_REMINDER_GAP_MS = 60 * 60_000;

/**
 * The instant a reminder for `leadMinutes` should go out, with quiet hours
 * applied. Independent of "now" (so the dispatcher, running AT that instant,
 * gets the same answer as the scheduler did); may be in the past.
 */
export function reminderSendTime(
  startAt: Date,
  leadMinutes: number,
  tz: string,
): Date {
  const raw = new Date(startAt.getTime() - leadMinutes * 60_000);
  // Without `earliest`, shiftIntoWindow always returns a time. `notAfter` is
  // strictly before the start: a 09:00 opening is no reminder for a 09:00 visit.
  return shiftIntoWindow(raw, tz, SETTINGS_REMINDER_SEND_WINDOW, {
    notAfter: new Date(startAt.getTime() - 1),
  })!;
}

/**
 * Send time per lead for one appointment; `null` = do not send that lead:
 *  - FR-M005: booked closer to the start than the lead, or its (shifted) time
 *    has already passed — never a late reminder;
 *  - quiet hours put it within {@link MIN_REMINDER_GAP_MS} of a reminder for a
 *    SHORTER lead, which is kept instead (it is the more useful, closer one).
 *
 * Deterministic for a given input, so repeat calls agree about which lead was
 * dropped.
 */
export function planReminderSendTimes(
  startAt: Date,
  leads: readonly number[],
  tz: string,
  now: number = Date.now(),
): Map<number, Date | null> {
  const plan = new Map<number, Date | null>();
  const kept: number[] = [];
  for (const lead of [...new Set(leads)].sort((a, b) => a - b)) {
    const raw = startAt.getTime() - lead * 60_000;
    const at = reminderSendTime(startAt, lead, tz);
    if (raw <= now || at.getTime() <= now) {
      plan.set(lead, null);
      continue;
    }
    if (kept.some((t) => Math.abs(t - at.getTime()) < MIN_REMINDER_GAP_MS)) {
      plan.set(lead, null);
      continue;
    }
    kept.push(at.getTime());
    plan.set(lead, at);
  }
  return plan;
}
