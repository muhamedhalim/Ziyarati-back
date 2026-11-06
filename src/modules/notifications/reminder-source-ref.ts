/**
 * The `source_ref` convention every Settings -> Reminders row is written under:
 * `appointment-reminder:{appointmentId}:{leadMinutes}`.
 *
 * A dependency-free module so the dispatcher (which re-checks a reminder against
 * its appointment at send time) can read it without importing
 * `ReminderSchedulerService`, which would close an import cycle
 * (dispatch -> reminder scheduler -> notification scheduler -> dispatch).
 * `reminder-scheduler.service.ts` re-exports both helpers for existing callers.
 */
export const REMINDER_REF_PREFIX = 'appointment-reminder:';

export const reminderSourceRef = (
  appointmentId: string,
  leadMinutes: number,
): string => `${REMINDER_REF_PREFIX}${appointmentId}:${leadMinutes}`;

/** Parses the trailing `{leadMinutes}` segment; `null` for anything not in this shape. */
export function leadMinutesFromReminderSourceRef(
  sourceRef?: string | null,
): number | null {
  if (!sourceRef?.startsWith(REMINDER_REF_PREFIX)) return null;
  const parts = sourceRef.split(':');
  const value = Number(parts[parts.length - 1]);
  return Number.isFinite(value) ? value : null;
}
