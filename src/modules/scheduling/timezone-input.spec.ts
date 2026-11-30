import {
  PLATFORM_DAY_START_SQL,
  PLATFORM_TIME_ZONE,
  PLATFORM_TODAY_SQL,
  hasExplicitOffset,
  isZonelessIso,
  parseInstantInZone,
  parsePlatformInstant,
  platformDayStartUtc,
  platformMonth,
  platformMonthStartSql,
  platformMonthStartUtc,
  platformToday,
  resolveZone,
  safeZone,
  zonedParts,
  zonedYmd,
} from './timezone.util';

describe('resolveZone', () => {
  it('prefers the first VALID candidate, skipping null/invalid ones', () => {
    expect(resolveZone(null, undefined, 'Not/AZone', 'Africa/Cairo')).toBe(
      'Africa/Cairo',
    );
    expect(resolveZone('Asia/Dubai', 'Africa/Cairo')).toBe('Asia/Dubai');
  });

  it('ends at Asia/Riyadh, never UTC, when nothing is valid', () => {
    expect(resolveZone()).toBe(PLATFORM_TIME_ZONE);
    expect(resolveZone(null, '', 'garbage')).toBe('Asia/Riyadh');
  });
});

describe('hasExplicitOffset / isZonelessIso', () => {
  it.each([
    ['2026-12-01T10:00:00Z', true],
    ['2026-12-01T10:00:00.000Z', true],
    ['2026-12-01T10:00:00+03:00', true],
    ['2026-12-01T10:00:00-0500', true],
    ['2026-12-01T10:00+03', true],
    ['2026-12-01T10:00', false],
    ['2026-12-01T10:00:00', false],
    ['2026-12-01 10:00', false],
    ['2026-12-01', false], // a date-only value is NOT an offset ("-01")
  ])('hasExplicitOffset(%s) = %s', (v, expected) => {
    expect(hasExplicitOffset(v)).toBe(expected);
  });

  it('flags zone-less datetimes and date-only values, not absolute ones', () => {
    expect(isZonelessIso('2026-12-01T10:00')).toBe(true);
    expect(isZonelessIso('2026-12-01')).toBe(true);
    expect(isZonelessIso('2026-12-01T10:00:00Z')).toBe(false);
    expect(isZonelessIso('2026-12-01T10:00:00+03:00')).toBe(false);
    expect(isZonelessIso('not a date')).toBe(false);
  });
});

describe('parseInstantInZone', () => {
  it('reads a zone-less time as Riyadh wall clock (UTC+3): 10:00 → 07:00Z', () => {
    expect(
      parseInstantInZone('2026-12-01T10:00', 'Asia/Riyadh').toISOString(),
    ).toBe('2026-12-01T07:00:00.000Z');
    expect(
      parseInstantInZone('2026-12-01T10:00:30', 'Asia/Riyadh').toISOString(),
    ).toBe('2026-12-01T07:00:30.000Z');
  });

  it('leaves an absolute instant untouched, whatever the zone', () => {
    expect(
      parseInstantInZone('2026-12-01T10:00:00Z', 'Asia/Riyadh').toISOString(),
    ).toBe('2026-12-01T10:00:00.000Z');
    expect(
      parseInstantInZone('2026-12-01T10:00:00+03:00', 'America/New_York').toISOString(),
    ).toBe('2026-12-01T07:00:00.000Z');
  });

  it('falls back to Riyadh (not UTC) for a missing or invalid zone', () => {
    expect(parseInstantInZone('2026-12-01T10:00', undefined).toISOString()).toBe(
      '2026-12-01T07:00:00.000Z',
    );
    expect(parseInstantInZone('2026-12-01T10:00', 'Nope/Zone').toISOString()).toBe(
      '2026-12-01T07:00:00.000Z',
    );
  });

  it('reads a date-only value as local midnight — the PREVIOUS UTC day in Riyadh', () => {
    const d = parseInstantInZone('2026-12-01', 'Asia/Riyadh');
    expect(d.toISOString()).toBe('2026-11-30T21:00:00.000Z');
    expect(zonedYmd(d, 'Asia/Riyadh')).toBe('2026-12-01');
  });

  it('keeps the midnight boundary: 00:30 Riyadh is 21:30Z the day before', () => {
    const d = parseInstantInZone('2026-12-01T00:30', 'Asia/Riyadh');
    expect(d.toISOString()).toBe('2026-11-30T21:30:00.000Z');
    expect(zonedYmd(d, 'Asia/Riyadh')).toBe('2026-12-01');
  });

  it('is DST-correct for a zone that has it (Africa/Cairo: +02 winter, +03 summer)', () => {
    // Winter: UTC+2 → 10:00 local is 08:00Z.
    expect(
      parseInstantInZone('2026-01-15T10:00', 'Africa/Cairo').toISOString(),
    ).toBe('2026-01-15T08:00:00.000Z');
    // Summer (Egypt observes DST again from 2023): UTC+3 → 07:00Z.
    expect(
      parseInstantInZone('2026-07-15T10:00', 'Africa/Cairo').toISOString(),
    ).toBe('2026-07-15T07:00:00.000Z');
  });

  it('returns an Invalid Date for garbage so callers keep their own isNaN checks', () => {
    expect(Number.isNaN(parseInstantInZone('garbage', 'Asia/Riyadh').getTime())).toBe(
      true,
    );
  });
});

describe('Riyadh is the single platform default', () => {
  it('safeZone degrades a missing / bad zone to Asia/Riyadh, never UTC', () => {
    expect(safeZone(null)).toBe('Asia/Riyadh');
    expect(safeZone(undefined)).toBe('Asia/Riyadh');
    expect(safeZone('Not/AZone')).toBe('Asia/Riyadh');
    expect(safeZone('Africa/Cairo')).toBe('Africa/Cairo');
    expect(safeZone('UTC')).toBe('UTC'); // an explicit, valid UTC choice is respected
  });

  it('a wall-clock read with a bad zone is Riyadh wall clock', () => {
    // 21:30Z is 00:30 on the NEXT day in Riyadh.
    expect(zonedYmd(new Date('2026-11-30T21:30:00Z'), 'garbage')).toBe('2026-12-01');
    expect(zonedParts(new Date('2026-11-30T21:30:00Z'), null).h).toBe(0);
  });

  it('platformToday / platformMonth / day & month starts follow the Saudi calendar', () => {
    const justBeforeMidnightUtc = new Date('2026-11-30T20:59:59.999Z'); // 23:59:59 Riyadh, 30 Nov
    const afterRiyadhMidnight = new Date('2026-11-30T21:00:00.000Z'); // 00:00 Riyadh, 1 Dec
    expect(platformToday(justBeforeMidnightUtc)).toBe('2026-11-30');
    expect(platformToday(afterRiyadhMidnight)).toBe('2026-12-01');
    expect(platformMonth(justBeforeMidnightUtc)).toBe('2026-11');
    expect(platformMonth(afterRiyadhMidnight)).toBe('2026-12');
    expect(platformDayStartUtc(afterRiyadhMidnight).toISOString()).toBe('2026-11-30T21:00:00.000Z');
    expect(platformDayStartUtc(justBeforeMidnightUtc).toISOString()).toBe('2026-11-29T21:00:00.000Z');
    expect(platformMonthStartUtc(afterRiyadhMidnight).toISOString()).toBe('2026-11-30T21:00:00.000Z');
    expect(platformMonthStartUtc(justBeforeMidnightUtc).toISOString()).toBe('2026-10-31T21:00:00.000Z');
  });

  it('parsePlatformInstant: bare date and zone-less datetime are Saudi; Z / offset are exact', () => {
    expect(parsePlatformInstant('2026-12-01').toISOString()).toBe('2026-11-30T21:00:00.000Z');
    expect(parsePlatformInstant('2026-12-01T10:00').toISOString()).toBe('2026-12-01T07:00:00.000Z');
    expect(parsePlatformInstant('2026-12-01T10:00:00Z').toISOString()).toBe('2026-12-01T10:00:00.000Z');
    expect(parsePlatformInstant('2026-12-01T10:00:00+03:00').toISOString()).toBe('2026-12-01T07:00:00.000Z');
  });

  it('the SQL boundaries are pinned to Asia/Riyadh, not the session zone', () => {
    expect(PLATFORM_DAY_START_SQL).toContain("AT TIME ZONE 'Asia/Riyadh'");
    expect(PLATFORM_TODAY_SQL).toContain("AT TIME ZONE 'Asia/Riyadh'");
    expect(platformMonthStartSql()).toContain("date_trunc('month'");
    expect(platformMonthStartSql(1)).toContain("interval '1 month'");
    expect(platformMonthStartSql()).not.toMatch(/now\(\)\)/); // never a bare now()
  });
});
