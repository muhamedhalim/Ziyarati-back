import { DAY_MS, TrialWindow } from './trial-engagement.schedule';
import {
  WINDOW_ENDED_MAX_AGE_MS,
  WINDOW_MESSAGE_MAX_AGE_MS,
  buildWindowSchedule,
  classifyDueSlots,
  nextWindowSlot,
} from './trial-window.schedule';

const START = new Date('2026-03-20T09:30:00.000Z'); // a few days before the EU/US DST changes
const at = (ms: number) => new Date(START.getTime() + ms);
const days = (n: number) => n * DAY_MS;
const window = (durationDays: number): TrialWindow => ({
  startsAt: START,
  endsAt: at(days(durationDays)),
});

/** `STAGE@dN` per slot. */
const shape = (w: TrialWindow) =>
  buildWindowSchedule(w).map(
    (s) => `${s.stage}@d${(s.dueAt.getTime() - START.getTime()) / DAY_MS}`,
  );

/** What a sweep at `START + offset` would do, as `STAGE:action`. */
const sweep = (w: TrialWindow, offsetMs: number) =>
  classifyDueSlots(w, at(offsetMs)).map((c) => `${c.slot.stage}:${c.action}`);

describe('trial-window.schedule — the automatic trial (owner decision D4)', () => {
  describe('buildWindowSchedule', () => {
    it('a 14-day trial: welcome, day 7, day 10, day 13, ended', () => {
      expect(shape(window(14))).toEqual([
        'WELCOME@d0',
        'DAY_7@d7',
        'DAY_10@d10',
        'DAY_13@d13',
        'ENDED@d14',
      ]);
    });

    it.each<[number, string[]]>([
      [1, ['WELCOME@d0', 'ENDED@d1']],
      [7, ['WELCOME@d0', 'ENDED@d7']], // day 7 == the end, so it is the ENDED notice, not a reminder
      [8, ['WELCOME@d0', 'DAY_7@d7', 'ENDED@d8']],
      [10, ['WELCOME@d0', 'DAY_7@d7', 'ENDED@d10']],
      [13, ['WELCOME@d0', 'DAY_7@d7', 'DAY_10@d10', 'ENDED@d13']],
      [
        30, // the reminder days are FIXED days from the start, not a fraction of the length
        ['WELCOME@d0', 'DAY_7@d7', 'DAY_10@d10', 'DAY_13@d13', 'ENDED@d30'],
      ],
    ])('a %p-day trial', (n, expected) => {
      expect(shape(window(n))).toEqual(expected);
    });

    it('is empty for a window that does not run forward', () => {
      expect(buildWindowSchedule({ startsAt: START, endsAt: START })).toEqual([]);
      expect(buildWindowSchedule({ startsAt: at(1), endsAt: START })).toEqual([]);
      expect(
        buildWindowSchedule({ startsAt: new Date('x'), endsAt: START }),
      ).toEqual([]);
    });

    it('is exact UTC arithmetic — a DST change inside the trial moves nothing', () => {
      // 2026-03-29 is the EU change; the offsets are still whole multiples of 24h.
      const w = window(14);
      for (const s of buildWindowSchedule(w)) {
        expect((s.dueAt.getTime() - START.getTime()) % DAY_MS).toBe(0);
      }
    });

    it('every message has sequence 0 — one per stage per clinic trial', () => {
      expect(buildWindowSchedule(window(14)).every((s) => s.sequence === 0)).toBe(
        true,
      );
    });
  });

  describe('classifyDueSlots — what a sweep claims', () => {
    const w = window(14);

    it('nothing before the start', () => {
      expect(sweep(w, -1)).toEqual([]);
    });

    it('the welcome is due the instant the trial starts', () => {
      expect(sweep(w, 0)).toEqual(['WELCOME:send']);
    });

    it('nothing new between the fixed days (the welcome stays "send" for a day, then MISSED)', () => {
      expect(sweep(w, days(1) - 1)).toEqual(['WELCOME:send']);
      expect(sweep(w, days(1) + 1)).toEqual(['WELCOME:missed']);
      expect(sweep(w, days(6))).toEqual(['WELCOME:missed']);
    });

    it.each<[string, number, string[]]>([
      ['day 7', 7, ['WELCOME:missed', 'DAY_7:send']],
      ['day 10', 10, ['WELCOME:missed', 'DAY_7:missed', 'DAY_10:send']],
      [
        'day 13',
        13,
        ['WELCOME:missed', 'DAY_7:missed', 'DAY_10:missed', 'DAY_13:send'],
      ],
      [
        'the end',
        14,
        [
          'WELCOME:missed',
          'DAY_7:missed',
          'DAY_10:missed',
          'DAY_13:missed',
          'ENDED:send',
        ],
      ],
    ])('%s: only that day\'s message is "send" — a sweep on time never bursts', (_n, d, expected) => {
      expect(sweep(w, days(d))).toEqual(expected);
    });

    it('a worker down for 20 hours still sends the reminder that fell inside the gap', () => {
      expect(sweep(w, days(7) + 20 * 3_600_000)).toContain('DAY_7:send');
    });

    it('a reminder older than a day is MISSED — recorded, never silently skipped', () => {
      expect(sweep(w, days(7) + WINDOW_MESSAGE_MAX_AGE_MS + 1)).toContain(
        'DAY_7:missed',
      );
      expect(sweep(w, days(7) + WINDOW_MESSAGE_MAX_AGE_MS)).toContain(
        'DAY_7:send',
      );
    });

    it('the ENDED notice stays sendable for a week — the clinic is still locked', () => {
      expect(sweep(w, days(14) + 3 * DAY_MS)).toContain('ENDED:send');
      expect(sweep(w, days(14) + WINDOW_ENDED_MAX_AGE_MS)).toContain('ENDED:send');
      expect(sweep(w, days(14) + WINDOW_ENDED_MAX_AGE_MS + 1)).toContain(
        'ENDED:missed',
      );
    });

    it('enabling messaging on a clinic already past day 10 records the old ones MISSED and sends the current one', () => {
      expect(sweep(w, days(11))).toEqual([
        'WELCOME:missed',
        'DAY_7:missed',
        'DAY_10:send', // still inside its 24h freshness
      ]);
      expect(sweep(w, days(12))).toEqual([
        'WELCOME:missed',
        'DAY_7:missed',
        'DAY_10:missed',
      ]);
    });

    it('is empty for an invalid window or clock', () => {
      expect(classifyDueSlots({ startsAt: START, endsAt: START }, at(0))).toEqual(
        [],
      );
      expect(classifyDueSlots(w, new Date('x'))).toEqual([]);
    });
  });

  describe('nextWindowSlot', () => {
    const w = window(14);
    it.each<[number, string | null]>([
      [-1, 'WELCOME'],
      [0, 'DAY_7'],
      [days(7), 'DAY_10'],
      [days(10), 'DAY_13'],
      [days(13), 'ENDED'],
      [days(14), null],
    ])('at +%p ms the next is %p', (offset, next) => {
      expect(nextWindowSlot(w, at(offset))?.stage ?? null).toBe(next);
    });
  });
});
