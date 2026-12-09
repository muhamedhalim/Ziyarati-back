/**
 * Timezone helpers for the availability engine — dependency-free, DST-correct.
 *
 * Backed by the Intl/ICU IANA database (bundled with Node), so it handles any
 * `Asia/Riyadh`, `Africa/Cairo`, `Asia/Beirut`, … and their DST rules without a
 * third-party library. The engine evaluates working hours / holidays / day
 * boundaries in the BRANCH's local timezone, while appointments stay stored as
 * UTC `timestamptz`.
 *
 * Model:
 *   input (absolute ISO)  → stored UTC          (no conversion needed)
 *   local wall-clock      → UTC instant         (zonedWallToUtc / zonedHhmmToUtc)
 *   UTC instant           → local calendar date (zonedYmd)
 *   local date            → [startUtc, endUtc)  (zonedDayBoundsUtc)
 */

/** Platform operating zone (Saudi Arabia, UTC+3, no DST). */
export const PLATFORM_TIME_ZONE = 'Asia/Riyadh';
const _fmtCache = new Map<string, Intl.DateTimeFormat>();
/**
 * Validity per zone id. Building an Intl.DateTimeFormat just to test a zone is
 * the expensive part of every sweep over many customers, so the answer is
 * remembered. Bounded because the ids can come from user input.
 */
const _validCache = new Map<string, boolean>();
const VALID_CACHE_MAX = 500;

/** Validate an IANA zone id; callers fall back to Asia/Riyadh when invalid/misconfigured. */
export function isValidTimeZone(tz: string | null | undefined): boolean {
  if (!tz) return false;
  const known = _validCache.get(tz);
  if (known !== undefined) return known;
  let ok: boolean;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    ok = true;
  } catch {
    ok = false;
  }
  if (_validCache.size >= VALID_CACHE_MAX) _validCache.clear();
  _validCache.set(tz, ok);
  return ok;
}

/**
 * Never let a bad / missing zone break booking or a sweep — degrade to the
 * platform zone (Asia/Riyadh), NOT UTC: a clinic whose zone was never set is a
 * Saudi clinic, and UTC would shift every wall-clock decision by 3 hours.
 */
export function safeZone(tz: string | null | undefined): string {
  return isValidTimeZone(tz) ? (tz as string) : PLATFORM_TIME_ZONE;
}

function formatter(tz: string): Intl.DateTimeFormat {
  let f = _fmtCache.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', {
      timeZone: tz,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
    _fmtCache.set(tz, f);
  }
  return f;
}

export interface ZonedParts {
  y: number;
  mo: number;
  d: number;
  h: number;
  mi: number;
  s: number;
}

function partsInZone(date: Date, tz: string): ZonedParts {
  const map: Record<string, string> = {};
  for (const p of formatter(tz).formatToParts(date)) {
    if (p.type !== 'literal') map[p.type] = p.value;
  }
  return {
    y: +map.year,
    mo: +map.month,
    d: +map.day,
    h: +map.hour,
    mi: +map.minute,
    s: +map.second,
  };
}

/**
 * Wall-clock parts of an instant in `tz` (hour is 0–23). An unknown zone reads
 * as the platform zone (Asia/Riyadh), so one clinic's bad setting can never throw inside a sweep.
 */
export function zonedParts(date: Date, tz: string | null | undefined): ZonedParts {
  return partsInZone(date, safeZone(tz));
}

/** Offset (ms) of `tz` at the given instant: (zone wall-clock) − UTC. */
function offsetMs(date: Date, tz: string): number {
  const p = partsInZone(date, tz);
  const asUtc = Date.UTC(p.y, p.mo - 1, p.d, p.h, p.mi, p.s);
  return asUtc - date.getTime();
}

/** Local calendar date 'YYYY-MM-DD' of an instant, in `tz`. */
export function zonedYmd(date: Date, tz: string | null | undefined): string {
  const z = safeZone(tz);
  const p = partsInZone(date, z);
  return `${p.y}-${String(p.mo).padStart(2, '0')}-${String(p.d).padStart(2, '0')}`;
}

/**
 * Wall-clock (y, mo, d, h, mi) in `tz` → the matching UTC instant. Two-pass so a
 * DST transition between the guess and the real offset is corrected. (For KSA /
 * most Arab zones there is no DST, so this is a fixed offset; the two-pass keeps
 * it correct for Cairo/Beirut/… when the region expands.)
 */
export function zonedWallToUtc(
  y: number,
  mo: number,
  d: number,
  h: number,
  mi: number,
  tz: string,
): Date {
  const z = safeZone(tz);
  const guessUtc = Date.UTC(y, mo - 1, d, h, mi, 0);
  const off1 = offsetMs(new Date(guessUtc), z);
  const off2 = offsetMs(new Date(guessUtc - off1), z);
  return new Date(guessUtc - off2);
}

/** Local 'HH:MM' on local date `dateStr` ('YYYY-MM-DD') in `tz` → UTC Date. */
export function zonedHhmmToUtc(dateStr: string, hhmm: string, tz: string): Date {
  const [y, mo, d] = dateStr.split('-').map(Number);
  const [h, mi] = hhmm.slice(0, 5).split(':').map(Number);
  return zonedWallToUtc(y, mo, d, h, mi, tz);
}

/**
 * First valid zone among `candidates` (typically branch → booked snapshot →
 * tenant default), ending at the platform zone. `safeZone(x)` is the
 * single-candidate form of this.
 */
export function resolveZone(
  ...candidates: Array<string | null | undefined>
): string {
  for (const c of candidates) if (isValidTimeZone(c)) return c as string;
  return PLATFORM_TIME_ZONE;
}

const OFFSET_SUFFIX = /(?:[zZ]|[+-]\d{2}(?::?\d{2})?)$/;
const NAIVE_DATETIME =
  /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?$/;
const DATE_ONLY = /^(\d{4})-(\d{2})-(\d{2})$/;

/** True when an ISO string pins an absolute instant (`Z` or `±hh[:mm]`). */
export function hasExplicitOffset(value: string): boolean {
  return /[T ]\d{2}:\d{2}/.test(value) && OFFSET_SUFFIX.test(value.trim());
}

/**
 * Parse an ISO input to an instant. A string carrying `Z` / an offset is
 * absolute and parsed as-is. A zone-less wall-clock string (`2026-12-01T10:00`)
 * is read as local time in `zone` instead of the server's UTC, which is what
 * silently shifted Saudi bookings by 3 hours. A date-only string reads as local
 * midnight. Returns an Invalid Date for anything unparseable (callers already
 * test `isNaN`).
 */
export function parseInstantInZone(
  value: string,
  zone: string | null | undefined,
): Date {
  const v = value.trim();
  if (hasExplicitOffset(v)) return new Date(v);
  const z = resolveZone(zone);
  const m = NAIVE_DATETIME.exec(v);
  if (m) {
    const [y, mo, d, h, mi] = [m[1], m[2], m[3], m[4], m[5]].map(Number);
    const base = zonedWallToUtc(y, mo, d, h, mi, z);
    return new Date(base.getTime() + (m[6] ? Number(m[6]) * 1000 : 0));
  }
  const dm = DATE_ONLY.exec(v);
  if (dm) return zonedWallToUtc(+dm[1], +dm[2], +dm[3], 0, 0, z);
  return new Date(v);
}

/** True when `value` is a zone-less ISO string that needs `parseInstantInZone`. */
export function isZonelessIso(value: string): boolean {
  const v = value.trim();
  return NAIVE_DATETIME.test(v) || DATE_ONLY.test(v);
}

/** Local day [00:00, next-day 00:00) for `dateStr` in `tz`, as UTC bounds. */
export function zonedDayBoundsUtc(
  dateStr: string,
  tz: string,
): { dayStart: Date; dayEnd: Date } {
  const [y, mo, d] = dateStr.split('-').map(Number);
  const dayStart = zonedWallToUtc(y, mo, d, 0, 0, tz);
  // Next local calendar day (UTC-date arithmetic on the date parts is safe).
  const next = new Date(Date.UTC(y, mo - 1, d) + 86_400_000);
  const dayEnd = zonedWallToUtc(
    next.getUTCFullYear(),
    next.getUTCMonth() + 1,
    next.getUTCDate(),
    0,
    0,
    tz,
  );
  return { dayStart, dayEnd };
}

/** Today's calendar date ('YYYY-MM-DD') on the platform (Asia/Riyadh) clock. */
export function platformToday(now: Date = new Date()): string {
  return zonedYmd(now, PLATFORM_TIME_ZONE);
}

/** The current calendar month ('YYYY-MM') on the platform (Asia/Riyadh) clock. */
export function platformMonth(now: Date = new Date()): string {
  return platformToday(now).slice(0, 7);
}

/** First instant (UTC) of the platform calendar day containing `now`. */
export function platformDayStartUtc(now: Date = new Date()): Date {
  return zonedDayBoundsUtc(platformToday(now), PLATFORM_TIME_ZONE).dayStart;
}

/** First instant (UTC) of the platform calendar month containing `now`. */
export function platformMonthStartUtc(now: Date = new Date()): Date {
  const [y, m] = platformMonth(now).split('-').map(Number);
  return zonedWallToUtc(y, m, 1, 0, 0, PLATFORM_TIME_ZONE);
}

/**
 * SQL twins of `platformToday` / `platformDayStartUtc` / `platformMonthStartUtc`.
 * A bare `date_trunc('day', now())` follows the Postgres SESSION timezone
 * (usually UTC), which puts 00:00–03:00 Saudi time on the previous day; these
 * pin the boundary to Asia/Riyadh. The constants are literals (no user input).
 */
export const PLATFORM_TODAY_SQL = `((now() AT TIME ZONE '${PLATFORM_TIME_ZONE}')::date)`;
export const PLATFORM_DAY_START_SQL = `(date_trunc('day', now() AT TIME ZONE '${PLATFORM_TIME_ZONE}') AT TIME ZONE '${PLATFORM_TIME_ZONE}')`;
/** First instant of the Riyadh month, `monthsBack` months before the current one. */
export function platformMonthStartSql(monthsBack = 0): string {
  const shift =
    monthsBack > 0 ? ` - interval '${Math.trunc(monthsBack)} month'` : '';
  return `((date_trunc('month', now() AT TIME ZONE '${PLATFORM_TIME_ZONE}')${shift}) AT TIME ZONE '${PLATFORM_TIME_ZONE}')`;
}

/**
 * Parse a request-supplied ISO date/time on the platform clock: `Z` / offset =
 * exact instant, a zone-less datetime or a bare date = Saudi wall-clock. Use for
 * list filters and schedule times that have no branch in scope; when a branch
 * IS in scope use `parseInstantInZone(value, branch.timezone)`.
 */
export function parsePlatformInstant(value: string): Date {
  return parseInstantInZone(value, PLATFORM_TIME_ZONE);
}

/**
 * How the platform zone is named to people. Patients and staff are never shown
 * an IANA id or "UTC" — a stored instant is UTC, the time they read is Saudi.
 */
export const PLATFORM_TIME_ZONE_LABEL = 'Saudi time (GMT+3)';

/**
 * True only for the platform zone. Clinics and branches are Saudi: a branch or
 * clinic zone that differs from it would make the same appointment read at two
 * different times on two screens, so no write path may store anything else.
 */
export function isPlatformTimeZone(tz: unknown): boolean {
  return tz === PLATFORM_TIME_ZONE;
}

/** 'HH:MM' (24h) wall clock of an instant in `tz` (bad / missing zone = Riyadh). */
export function zonedHhmm(date: Date, tz: string | null | undefined): string {
  const p = partsInZone(date, safeZone(tz));
  return `${String(p.h).padStart(2, '0')}:${String(p.mi).padStart(2, '0')}`;
}

/** One instant as the person reading it sees it — never as a UTC instant. */
export interface LocalInstant {
  /** Local calendar date, `YYYY-MM-DD`. */
  date: string;
  /** Local wall clock, 24h `HH:MM`. */
  time: string;
  /** Local wall clock, 12h `h:MM AM|PM`. */
  time12: string;
  /** `DD/MM/YYYY - hh:MM AM|PM`, the shape used in booking confirmations. */
  display: string;
  /** The IANA zone these fields are in. */
  timezone: string;
}

/**
 * An instant (Date or ISO string with `Z`/offset) rendered in the business zone.
 * This is the ONE place that turns a stored instant into the date and time a
 * patient is told; the AI tools, the booking context block and notifications
 * all go through it so none of them can show the UTC hour by mistake.
 * Returns null for an unparseable value.
 */
export function describeInstant(
  value: Date | string,
  tz?: string | null,
): LocalInstant | null {
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return null;
  const zone = safeZone(tz);
  const p = partsInZone(date, zone);
  const pad = (n: number) => String(n).padStart(2, '0');
  const h12 = p.h % 12 === 0 ? 12 : p.h % 12;
  const ampm = p.h < 12 ? 'AM' : 'PM';
  return {
    date: `${p.y}-${pad(p.mo)}-${pad(p.d)}`,
    time: `${pad(p.h)}:${pad(p.mi)}`,
    time12: `${h12}:${pad(p.mi)} ${ampm}`,
    display: `${pad(p.d)}/${pad(p.mo)}/${p.y} - ${pad(h12)}:${pad(p.mi)} ${ampm}`,
    timezone: zone,
  };
}
