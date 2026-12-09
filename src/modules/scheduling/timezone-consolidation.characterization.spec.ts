/**
 * CQ-04 characterization. The `legacy*` functions below are FROZEN verbatim
 * copies of the hand-rolled timezone implementations that existed before they
 * were folded into `timezone.util.ts`. Every consolidated function must return
 * exactly what its frozen original returned, over zones with and without DST,
 * on both sides of each transition, and for invalid zone ids.
 *
 * Do not "improve" the legacy copies: they are the expected values.
 */
import {
  zonedParts,
  zonedWallToUtc,
  zonedYmd,
  isValidTimeZone,
  safeZone,
} from './timezone.util';
import {
  DEFAULT_SEND_WINDOW,
  inWindow,
  shiftIntoWindow,
  type SendWindow,
} from '../notifications/rule-library/send-window.util';
import { localClock } from '../workflow/birthday-greeting.sweep.service';
import { localDateIn } from '../appointment/follow-up-date.util';
import { describeToday } from '../ai/prompt/turn-clock';
import {
  dayRangeInZone,
  isValidTimeZone as analyticsIsValid,
  todayInZone,
  dayRangeUtc,
} from '../analytics/analytics.constants';
import { safeTimeZone } from '../whatsapp/whatsapp-notification-analytics.calc';
import { isValidTimezone as importIsValid } from '../platform-sales/clinic-import.util';

// ---------------------------------------------------------------- legacy ----
interface LParts {
  y: number;
  m: number;
  d: number;
  h: number;
  min: number;
}
function legacyPartsIn(date: Date, timeZone: string): LParts {
  const options = {
    year: 'numeric',
    month: 'numeric',
    day: 'numeric',
    hour: 'numeric',
    minute: 'numeric',
    hourCycle: 'h23',
  } as const;
  let parts: Intl.DateTimeFormatPart[];
  try {
    parts = new Intl.DateTimeFormat('en-US', {
      ...options,
      timeZone,
    }).formatToParts(date);
  } catch {
    parts = new Intl.DateTimeFormat('en-US', {
      ...options,
      timeZone: 'Asia/Riyadh',
    }).formatToParts(date);
  }
  const num = (t: string) => Number(parts.find((p) => p.type === t)?.value);
  return {
    y: num('year'),
    m: num('month'),
    d: num('day'),
    h: num('hour'),
    min: num('minute'),
  };
}
function legacyUtcFromLocal(
  y: number,
  m: number,
  d: number,
  h: number,
  min: number,
  tz: string,
): Date {
  const wanted = Date.UTC(y, m - 1, d, h, min);
  let guess = wanted;
  for (let i = 0; i < 2; i += 1) {
    const p = legacyPartsIn(new Date(guess), tz);
    guess -= Date.UTC(p.y, p.m - 1, p.d, p.h, p.min) - wanted;
  }
  return new Date(guess);
}
function legacyInWindow(at: Date, tz: string, w: SendWindow): boolean {
  const { h } = legacyPartsIn(at, tz);
  return h >= w.startHour && h < w.endHour;
}
function legacyShift(
  at: Date,
  tz: string,
  w: SendWindow,
  opts: { notAfter?: Date; earliest?: Date } = {},
): Date | null {
  if (legacyInWindow(at, tz, w)) return at;
  const p = legacyPartsIn(at, tz);
  const opening = (o: number) =>
    legacyUtcFromLocal(p.y, p.m, p.d + o, w.startHour, 0, tz);
  const closing = (o: number) =>
    new Date(
      legacyUtcFromLocal(p.y, p.m, p.d + o, w.endHour, 0, tz).getTime() -
        60_000,
    );
  const later = p.h < w.startHour ? opening(0) : opening(1);
  if (!opts.notAfter || later.getTime() <= opts.notAfter.getTime())
    return later;
  const earlier = p.h >= w.endHour ? closing(0) : closing(-1);
  if (!opts.earliest || earlier.getTime() > opts.earliest.getTime())
    return earlier;
  return null;
}
function legacyLocalHour(now: Date, timeZone: string): number {
  const options = { hour: 'numeric', hourCycle: 'h23' } as const;
  let parts: Intl.DateTimeFormatPart[];
  try {
    parts = new Intl.DateTimeFormat('en-US', {
      ...options,
      timeZone,
    }).formatToParts(now);
  } catch {
    parts = new Intl.DateTimeFormat('en-US', {
      ...options,
      timeZone: 'Asia/Riyadh',
    }).formatToParts(now);
  }
  return Number(parts.find((p) => p.type === 'hour')?.value);
}
function legacyLocalClock(now: Date, timeZone: string) {
  const options = {
    year: 'numeric',
    month: 'numeric',
    day: 'numeric',
    hour: 'numeric',
    hourCycle: 'h23',
  } as const;
  let parts: Intl.DateTimeFormatPart[];
  try {
    parts = new Intl.DateTimeFormat('en-US', {
      ...options,
      timeZone,
    }).formatToParts(now);
  } catch {
    parts = new Intl.DateTimeFormat('en-US', {
      ...options,
      timeZone: 'Asia/Riyadh',
    }).formatToParts(now);
  }
  const num = (type: string) => Number(parts.find((p) => p.type === type)?.value);
  return {
    year: num('year'),
    month: num('month'),
    day: num('day'),
    hour: num('hour'),
  };
}
function legacyLocalDateIn(now: Date, timeZone?: string | null): string {
  const format = (tz: string) =>
    new Intl.DateTimeFormat('en-CA', {
      timeZone: tz,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(now);
  try {
    return format(timeZone || 'Asia/Riyadh');
  } catch {
    return format('Asia/Riyadh');
  }
}
function legacyCalendarDateInZone(date: Date, timeZone: string): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(date);
}
function legacyDescribeToday(
  timezone: string | null | undefined,
  now: Date,
): string {
  const requested = timezone?.trim() || 'Asia/Riyadh';
  let zone = requested;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: requested });
  } catch {
    zone = 'Asia/Riyadh';
  }
  const date = new Intl.DateTimeFormat('en-CA', {
    timeZone: zone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(now);
  const weekday = new Intl.DateTimeFormat('en-US', {
    timeZone: zone,
    weekday: 'long',
  }).format(now);
  return `today: ${date} (${weekday}, ${zone}). Resolve "today", "tomorrow" and every other relative date from THIS, never from memory, and pass the result as YYYY-MM-DD.`;
}
function legacyZoneOffsetMs(instant: number, tz: string): number {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: tz,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  }).formatToParts(new Date(instant));
  const get = (t: string) => Number(parts.find((p) => p.type === t)?.value);
  const asUtc = Date.UTC(
    get('year'),
    get('month') - 1,
    get('day'),
    get('hour'),
    get('minute'),
    get('second'),
  );
  return asUtc - Math.floor(instant / 1000) * 1000;
}
function legacyZonedMidnight(dateStr: string, tz: string): number {
  const naive = new Date(`${dateStr}T00:00:00.000Z`).getTime();
  let guess = naive - legacyZoneOffsetMs(naive, tz);
  guess = naive - legacyZoneOffsetMs(guess, tz);
  return guess;
}
function legacyNextDay(dateStr: string): string {
  return new Date(dayRangeUtc(dateStr).start.getTime() + 86_400_000)
    .toISOString()
    .slice(0, 10);
}
function legacyDayRangeInZone(dateStr: string, tz: string) {
  return {
    start: new Date(legacyZonedMidnight(dateStr, tz)),
    end: new Date(legacyZonedMidnight(legacyNextDay(dateStr), tz) - 1),
  };
}
function legacyTodayInZone(tz: string, now: Date): string {
  return new Date(now.getTime() + legacyZoneOffsetMs(now.getTime(), tz))
    .toISOString()
    .slice(0, 10);
}
function legacyValid(tz: string | null | undefined): boolean {
  if (!tz) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}
function legacySafeTimeZone(c: string | null | undefined): string {
  if (!c) return 'Asia/Riyadh';
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: c });
    return c;
  } catch {
    return 'Asia/Riyadh';
  }
}

// ---------------------------------------------------------------- fixtures --
const VALID_ZONES = [
  'Asia/Riyadh',
  'Africa/Cairo',
  'Asia/Beirut',
  'Europe/London',
  'America/New_York',
  'Australia/Lord_Howe',
  'Pacific/Apia',
  'UTC',
];
const BAD_ZONES = ['Not/AZone', '', '  ', 'GMT+3'];
// Days on/around 2026 DST transitions, plus plain winter/summer days.
const DST_DAYS = [
  '2026-03-07',
  '2026-03-28',
  '2026-04-03',
  '2026-04-24',
  '2026-10-03',
  '2026-10-24',
  '2026-10-30',
  '2026-11-01',
  '2026-01-15',
  '2026-07-15',
];

function instantsAround(day: string, stepMin: number): Date[] {
  const base = Date.parse(`${day}T00:00:00Z`);
  const out: Date[] = [];
  for (let t = base; t < base + 3 * 86_400_000; t += stepMin * 60_000)
    out.push(new Date(t));
  return out;
}
const ALL_INSTANTS = DST_DAYS.flatMap((d) => instantsAround(d, 30));

describe('CQ-04 characterization — fixture sanity', () => {
  it('covers thousands of instants', () => {
    expect(ALL_INSTANTS.length).toBeGreaterThan(1400);
  });
});

describe('CQ-04 — zone validation (4 copies → 1)', () => {
  it.each([...VALID_ZONES, ...BAD_ZONES])(
    '%j: every validator agrees with the frozen original',
    (tz) => {
      expect(isValidTimeZone(tz)).toBe(legacyValid(tz));
      expect(analyticsIsValid(tz)).toBe(legacyValid(tz));
      // The clinic import is deliberately STRICTER since the 2026-12 Saudi-time
      // standard: a zone is importable only if it is valid AND Asia/Riyadh.
      expect(importIsValid(tz)).toBe(legacyValid(tz) && tz === 'Asia/Riyadh');
      expect(safeTimeZone(tz)).toBe(legacySafeTimeZone(tz));
    },
  );
  it('null/undefined', () => {
    for (const v of [null, undefined]) {
      expect(isValidTimeZone(v)).toBe(false);
      expect(analyticsIsValid(v)).toBe(false);
      expect(safeTimeZone(v)).toBe('Asia/Riyadh');
      expect(safeZone(v)).toBe('Asia/Riyadh');
    }
  });
  it('is stable on repeated (cached) calls', () => {
    for (let i = 0; i < 3; i += 1) {
      expect(isValidTimeZone('Asia/Riyadh')).toBe(true);
      expect(isValidTimeZone('Not/AZone')).toBe(false);
    }
  });
});

describe('CQ-04 — wall-clock parts (send-window, rule sweep, birthday sweep)', () => {
  it.each([...VALID_ZONES, ...BAD_ZONES])(
    '%j: parts and hour match the originals at every sampled instant',
    (tz) => {
      for (const at of ALL_INSTANTS) {
        const legacy = legacyPartsIn(at, tz);
        const p = zonedParts(at, tz);
        expect({ y: p.y, m: p.mo, d: p.d, h: p.h, min: p.mi }).toEqual(legacy);
        expect(p.h).toBe(legacyLocalHour(at, tz));
        expect(localClock(at, tz)).toEqual(legacyLocalClock(at, tz));
      }
    },
  );
});

describe('CQ-04 — send window (inWindow / shiftIntoWindow)', () => {
  const windows: SendWindow[] = [
    DEFAULT_SEND_WINDOW,
    { startHour: 0, endHour: 24 },
    { startHour: 22, endHour: 24 },
    { startHour: 1, endHour: 3 },
  ];
  it.each([...VALID_ZONES, 'Not/AZone'])(
    '%j: identical results incl. notAfter/earliest paths',
    (tz) => {
      for (const at of ALL_INSTANTS.filter((_, i) => i % 3 === 0)) {
        for (const w of windows) {
          expect(inWindow(at, tz, w)).toBe(legacyInWindow(at, tz, w));
          expect(shiftIntoWindow(at, tz, w)?.getTime()).toBe(
            legacyShift(at, tz, w)?.getTime(),
          );
          const notAfter = new Date(at.getTime() + 5 * 3_600_000);
          const earliest = new Date(at.getTime() - 20 * 3_600_000);
          expect(
            shiftIntoWindow(at, tz, w, { notAfter, earliest })?.getTime(),
          ).toBe(legacyShift(at, tz, w, { notAfter, earliest })?.getTime());
          const tight = {
            notAfter: new Date(at.getTime() + 60_000),
            earliest: new Date(at.getTime() - 60_000),
          };
          expect(shiftIntoWindow(at, tz, w, tight)?.getTime()).toBe(
            legacyShift(at, tz, w, tight)?.getTime(),
          );
        }
      }
    },
  );
});

describe('CQ-04 — calendar date in zone (follow-up, trial engagement, AI turn clock)', () => {
  it.each([...VALID_ZONES, ...BAD_ZONES])(
    '%j: same Y-M-D as the originals',
    (tz) => {
      for (const at of ALL_INSTANTS) {
        expect(localDateIn(at, tz)).toBe(legacyLocalDateIn(at, tz));
        expect(describeToday(tz, at)).toBe(legacyDescribeToday(tz, at));
        if (legacyValid(tz))
          expect(zonedYmd(at, tz)).toBe(legacyCalendarDateInZone(at, tz));
      }
    },
  );
  it('null / undefined zone read as Asia/Riyadh', () => {
    const at = new Date('2026-06-01T23:30:00Z');
    for (const tz of [null, undefined]) {
      expect(localDateIn(at, tz)).toBe(legacyLocalDateIn(at, tz));
      expect(describeToday(tz, at)).toBe(legacyDescribeToday(tz, at));
    }
  });
});

describe('CQ-04 — analytics day boundaries', () => {
  const days = [
    '2026-03-07',
    '2026-03-08',
    '2026-03-28',
    '2026-03-29',
    '2026-04-03',
    '2026-04-04',
    '2026-04-24',
    '2026-04-25',
    '2026-10-24',
    '2026-10-25',
    '2026-11-01',
    '2026-02-28',
  ];
  it.each(VALID_ZONES)('%j: dayRangeInZone matches the original', (tz) => {
    for (const d of days) {
      const a = dayRangeInZone(d, tz);
      const b = legacyDayRangeInZone(d, tz);
      expect([a.start.getTime(), a.end.getTime()]).toEqual([
        b.start.getTime(),
        b.end.getTime(),
      ]);
    }
  });
  it.each(VALID_ZONES)('%j: todayInZone matches the original', (tz) => {
    for (const at of ALL_INSTANTS)
      expect(todayInZone(tz, at)).toBe(legacyTodayInZone(tz, at));
  });
  it.each(VALID_ZONES)(
    '%j: zonedWallToUtc(midnight) is the same instant as the analytics midnight',
    (tz) => {
      for (const d of days) {
        const [y, m, dd] = d.split('-').map(Number);
        expect(zonedWallToUtc(y, m, dd, 0, 0, tz).getTime()).toBe(
          legacyZonedMidnight(d, tz),
        );
      }
    },
  );
});
