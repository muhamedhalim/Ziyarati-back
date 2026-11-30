import { safeZone, zonedYmd } from '../../scheduling/timezone.util';

/**
 * The "what day is it" line every patient-facing AI turn carries.
 *
 * The model has no clock. Asked for "tomorrow" it produces a date from its
 * training data — observed live as a `search_public_availability` call for
 * `2023-10-29`, which returned no windows, after which the assistant told the
 * visitor there was nothing available. The clinic, branch and doctor were all
 * correct; only the day was invented. The server knows the date, so the server
 * states it, in the timezone the availability engine reads a `date` in (the
 * BRANCH's, not the patient's).
 *
 * Pure and dependency-free so the public widget's pinned block and the
 * WhatsApp one are guaranteed to say the same thing.
 */
export function describeToday(
  timezone?: string | null,
  now: Date = new Date(),
): string {
  // A missing / unrecognised IANA zone must not cost the whole block: it reads
  // as the platform zone (Asia/Riyadh), and the line says so.
  const zone = safeZone(timezone?.trim());
  const date = zonedYmd(now, zone);
  const weekday = new Intl.DateTimeFormat('en-US', {
    timeZone: zone,
    weekday: 'long',
  }).format(now);
  return `today: ${date} (${weekday}, ${zone}). Resolve "today", "tomorrow" and every other relative date from THIS, never from memory, and pass the result as YYYY-MM-DD.`;
}
