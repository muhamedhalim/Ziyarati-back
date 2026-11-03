import {
  DAY_MS,
  TRIAL_FINAL_WINDOW_DAYS,
  TRIAL_FOLLOW_UP_FINAL_GUARD_MS,
  TRIAL_FOLLOW_UP_INTERVAL,
  TRIAL_WELCOME_MAX_AGE_MS,
  TrialMessageSlot,
  TrialWindow,
  buildTrialSchedule,
  computeDueMessage,
  daysRemaining,
  elapsedPercent,
  hasFinalMessage,
  nextScheduledMessage,
  normalizeFollowUpIntervalDays,
  slotKey,
  trialDurationDays,
} from './trial-engagement.schedule';

const START = new Date('2026-03-20T09:30:00.000Z'); // a few days before the EU/US DST changes
const at = (ms: number) => new Date(START.getTime() + ms);
const days = (n: number) => n * DAY_MS;
const trial = (durationDays: number): TrialWindow => ({
  startsAt: START,
  endsAt: at(days(durationDays)),
});
const cfg = (followUpIntervalDays = 4) => ({ followUpIntervalDays });

/** `STAGE:seq@dN` for each slot, with N the (possibly fractional) day offset from the start. */
const shape = (slots: TrialMessageSlot[]): string[] =>
  slots.map(
    (s) => `${slotKey(s)}@d${(s.dueAt.getTime() - START.getTime()) / DAY_MS}`,
  );

describe('trial-engagement.schedule', () => {
  describe('buildTrialSchedule — the calendar', () => {
    // The table in the module docblock, executable.
    it.each<[number, number, string[]]>([
      [1, 4, ['WELCOME:0@d0']],
      [2, 4, ['WELCOME:0@d0']],
      [3, 4, ['WELCOME:0@d0']], // D == F: no FINAL, so the welcome is the only message
      [4, 4, ['WELCOME:0@d0', 'FINAL:0@d1']],
      [7, 4, ['WELCOME:0@d0', 'FINAL:0@d4']],
      [
        14,
        4,
        ['WELCOME:0@d0', 'FOLLOW_UP:1@d4', 'FOLLOW_UP:2@d8', 'FINAL:0@d11'],
      ],
      [
        30,
        4,
        [
          'WELCOME:0@d0',
          'FOLLOW_UP:1@d4',
          'FOLLOW_UP:2@d8',
          'FOLLOW_UP:3@d12',
          'FOLLOW_UP:4@d16',
          'FOLLOW_UP:5@d20',
          'FOLLOW_UP:6@d24',
          'FINAL:0@d27',
        ],
      ],
      [
        30,
        7,
        [
          'WELCOME:0@d0',
          'FOLLOW_UP:1@d7',
          'FOLLOW_UP:2@d14',
          'FOLLOW_UP:3@d21',
          'FINAL:0@d27',
        ],
      ],
      [30, 14, ['WELCOME:0@d0', 'FOLLOW_UP:1@d14', 'FINAL:0@d27']],
      [
        14,
        2,
        [
          'WELCOME:0@d0',
          'FOLLOW_UP:1@d2',
          'FOLLOW_UP:2@d4',
          'FOLLOW_UP:3@d6',
          'FOLLOW_UP:4@d8',
          'FINAL:0@d11',
        ],
      ],
    ])('a %i-day trial with a %i-day interval', (d, interval, expected) => {
      expect(shape(buildTrialSchedule(trial(d), cfg(interval)))).toEqual(
        expected,
      );
    });

    it('keeps a follow-up at least a day clear of the FINAL message (boundary: exactly a day clear is excluded)', () => {
      // 15-day trial, interval 4: FINAL at d12, follow-ups must be < d11. d12 would be 0 days clear.
      expect(shape(buildTrialSchedule(trial(15), cfg(4)))).toEqual([
        'WELCOME:0@d0',
        'FOLLOW_UP:1@d4',
        'FOLLOW_UP:2@d8',
        'FINAL:0@d12',
      ]);
      // 16-day trial: FINAL at d13, follow-ups < d12 — d12 itself is excluded (exactly 1 day clear).
      expect(shape(buildTrialSchedule(trial(16), cfg(4)))).toEqual([
        'WELCOME:0@d0',
        'FOLLOW_UP:1@d4',
        'FOLLOW_UP:2@d8',
        'FINAL:0@d13',
      ]);
      // 17-day trial: FINAL at d14, follow-ups < d13 — d12 now fits.
      expect(shape(buildTrialSchedule(trial(17), cfg(4))).slice(0, 4)).toEqual([
        'WELCOME:0@d0',
        'FOLLOW_UP:1@d4',
        'FOLLOW_UP:2@d8',
        'FOLLOW_UP:3@d12',
      ]);
    });

    it('uses the stored dates, not a fixed length: a non-whole-day trial keeps the same rules', () => {
      const endsAt = at(days(14) + 7 * 3_600_000); // 14d 7h
      const slots = buildTrialSchedule({ startsAt: START, endsAt }, cfg(4));
      // FINAL is due at d11.29 (end − 3d); a follow-up must be due before d10.29, so d4 and d8 fit and d12 does not.
      expect(slots.map(slotKey)).toEqual([
        'WELCOME:0',
        'FOLLOW_UP:1',
        'FOLLOW_UP:2',
        'FINAL:0',
      ]);
      const final = slots[slots.length - 1];
      expect(final.dueAt.getTime()).toBe(
        endsAt.getTime() - TRIAL_FINAL_WINDOW_DAYS * DAY_MS,
      );
      expect(trialDurationDays({ startsAt: START, endsAt })).toBe(14);
    });

    it('is plain UTC-instant arithmetic: every dueAt is start + n·interval exactly, across DST changes', () => {
      // A 30-day trial from 20 Mar crosses the US (8 Mar) and EU (29 Mar) clock changes.
      const slots = buildTrialSchedule(trial(30), cfg(4));
      slots
        .filter((s) => s.stage === 'FOLLOW_UP')
        .forEach((s) =>
          expect(s.dueAt.getTime()).toBe(
            START.getTime() + s.sequence * 4 * DAY_MS,
          ),
        );
    });

    it('returns no schedule for an invalid window', () => {
      expect(
        buildTrialSchedule({ startsAt: START, endsAt: START }, cfg()),
      ).toEqual([]);
      expect(
        buildTrialSchedule({ startsAt: at(1), endsAt: START }, cfg()),
      ).toEqual([]);
      expect(
        buildTrialSchedule(
          { startsAt: new Date('nope'), endsAt: at(days(14)) },
          cfg(),
        ),
      ).toEqual([]);
    });

    it('normalises a bad stored interval instead of looping or throwing', () => {
      const dflt = shape(
        buildTrialSchedule(trial(30), cfg(TRIAL_FOLLOW_UP_INTERVAL.DEFAULT)),
      );
      expect(shape(buildTrialSchedule(trial(30), cfg(Number.NaN)))).toEqual(
        dflt,
      );
      expect(
        shape(buildTrialSchedule(trial(30), cfg(Number.POSITIVE_INFINITY))),
      ).toEqual(dflt);
      // 0 and negatives clamp to the minimum (2), they never produce an infinite loop
      expect(buildTrialSchedule(trial(30), cfg(0)).length).toBe(
        buildTrialSchedule(trial(30), cfg(TRIAL_FOLLOW_UP_INTERVAL.MIN)).length,
      );
      expect(buildTrialSchedule(trial(30), cfg(-5)).length).toBeLessThan(40);
    });

    // Invariants over a wide grid, so no (duration, interval) pair can produce a malformed calendar.
    describe('invariants for every duration 1–90 days × every allowed interval', () => {
      const cases: [number, number][] = [];
      for (let d = 1; d <= 90; d++) {
        for (
          let i = TRIAL_FOLLOW_UP_INTERVAL.MIN;
          i <= TRIAL_FOLLOW_UP_INTERVAL.MAX;
          i++
        ) {
          cases.push([d, i]);
        }
      }

      it('holds for all combinations', () => {
        for (const [d, i] of cases) {
          const t = trial(d);
          const slots = buildTrialSchedule(t, cfg(i));
          const label = `D=${d} I=${i}`;
          const end = t.endsAt.getTime();

          // exactly one WELCOME, first, at the start
          expect(slots[0].stage).toBe('WELCOME');
          expect(slots[0].dueAt.getTime()).toBe(START.getTime());
          expect(slots.filter((s) => s.stage === 'WELCOME')).toHaveLength(1);

          // at most one FINAL, last, F days before the end, and only when D > F
          const finals = slots.filter((s) => s.stage === 'FINAL');
          expect(finals).toHaveLength(d > TRIAL_FINAL_WINDOW_DAYS ? 1 : 0);
          if (finals.length) {
            expect(slots[slots.length - 1]).toBe(finals[0]);
            expect(finals[0].dueAt.getTime()).toBe(
              end - TRIAL_FINAL_WINDOW_DAYS * DAY_MS,
            );
          }

          // strictly ascending, all inside [start, end)
          for (let k = 1; k < slots.length; k++) {
            expect(slots[k].dueAt.getTime()).toBeGreaterThan(
              slots[k - 1].dueAt.getTime(),
            );
          }
          for (const s of slots) {
            expect(s.dueAt.getTime()).toBeGreaterThanOrEqual(START.getTime());
            expect(s.dueAt.getTime()).toBeLessThan(end);
          }

          // follow-ups: contiguous sequence 1..n, spaced I days apart, clear of FINAL by the guard
          const fus = slots.filter((s) => s.stage === 'FOLLOW_UP');
          fus.forEach((s, idx) => {
            expect(s.sequence).toBe(idx + 1);
            expect(s.dueAt.getTime()).toBe(
              START.getTime() + (idx + 1) * i * DAY_MS,
            );
            if (finals.length) {
              expect(
                finals[0].dueAt.getTime() - s.dueAt.getTime(),
              ).toBeGreaterThan(TRIAL_FOLLOW_UP_FINAL_GUARD_MS);
            }
          });
          if (d <= TRIAL_FINAL_WINDOW_DAYS) expect(fus).toHaveLength(0);

          // identities are unique (the ledger's UNIQUE would otherwise reject the second)
          expect(new Set(slots.map(slotKey)).size).toBe(slots.length);

          // the next follow-up would NOT have fit (the series is maximal)
          const nextN = fus.length + 1;
          const nextDue = START.getTime() + nextN * i * DAY_MS;
          if (finals.length) {
            expect(nextDue).toBeGreaterThanOrEqual(
              finals[0].dueAt.getTime() - TRIAL_FOLLOW_UP_FINAL_GUARD_MS,
            );
          }
          void label;
        }
      });
    });
  });

  describe('computeDueMessage — what the sweep claims right now', () => {
    const t14 = trial(14);

    it('is the WELCOME at the moment the trial starts and for its first 24 hours', () => {
      expect(slotKey(computeDueMessage(t14, START, cfg())!)).toBe('WELCOME:0');
      expect(slotKey(computeDueMessage(t14, at(10 * 60_000), cfg())!)).toBe(
        'WELCOME:0',
      );
      expect(
        slotKey(computeDueMessage(t14, at(TRIAL_WELCOME_MAX_AGE_MS), cfg())!),
      ).toBe('WELCOME:0'); // exactly 24h: still fresh
    });

    it('sends no welcome once the trial is more than a day old, and nothing else is due yet', () => {
      expect(
        computeDueMessage(t14, at(TRIAL_WELCOME_MAX_AGE_MS + 1), cfg()),
      ).toBeNull();
      expect(computeDueMessage(t14, at(days(2)), cfg())).toBeNull();
      expect(computeDueMessage(t14, at(days(4) - 1), cfg())).toBeNull();
    });

    it('turns to each follow-up at its due time and keeps returning it until the next one', () => {
      expect(slotKey(computeDueMessage(t14, at(days(4)), cfg())!)).toBe(
        'FOLLOW_UP:1',
      );
      expect(slotKey(computeDueMessage(t14, at(days(7)), cfg())!)).toBe(
        'FOLLOW_UP:1',
      );
      expect(slotKey(computeDueMessage(t14, at(days(8)), cfg())!)).toBe(
        'FOLLOW_UP:2',
      );
      expect(slotKey(computeDueMessage(t14, at(days(10) + 5), cfg())!)).toBe(
        'FOLLOW_UP:2',
      );
    });

    it('catch-up: after downtime only the LATEST due message is returned, never the missed ones', () => {
      // worker dead from day 1 to day 9.5: FOLLOW_UP:1 (d4) and a stale welcome are skipped
      const due = computeDueMessage(t14, at(days(9) + days(0.5)), cfg());
      expect(slotKey(due!)).toBe('FOLLOW_UP:2');
      // worker dead from day 1 to day 12: the FINAL message wins over both follow-ups
      expect(slotKey(computeDueMessage(t14, at(days(12)), cfg())!)).toBe(
        'FINAL:0',
      );
    });

    it('the FINAL message stays due until the trial ends, then nothing is', () => {
      expect(slotKey(computeDueMessage(t14, at(days(11)), cfg())!)).toBe(
        'FINAL:0',
      );
      expect(slotKey(computeDueMessage(t14, at(days(14) - 1), cfg())!)).toBe(
        'FINAL:0',
      );
      expect(computeDueMessage(t14, at(days(14)), cfg())).toBeNull(); // the instant it ends
      expect(computeDueMessage(t14, at(days(20)), cfg())).toBeNull();
    });

    it('is null before the trial starts', () => {
      expect(computeDueMessage(t14, at(-1), cfg())).toBeNull();
    });

    it('a 3-day trial gets its welcome and nothing afterwards', () => {
      const t3 = trial(3);
      expect(slotKey(computeDueMessage(t3, at(60_000), cfg())!)).toBe(
        'WELCOME:0',
      );
      expect(computeDueMessage(t3, at(days(1) + 1), cfg())).toBeNull();
      expect(computeDueMessage(t3, at(days(2.9)), cfg())).toBeNull();
    });

    it('a 7-day trial: welcome, then the FINAL at day 4, no follow-up', () => {
      const t7 = trial(7);
      expect(slotKey(computeDueMessage(t7, START, cfg())!)).toBe('WELCOME:0');
      expect(computeDueMessage(t7, at(days(3)), cfg())).toBeNull();
      expect(slotKey(computeDueMessage(t7, at(days(4)), cfg())!)).toBe(
        'FINAL:0',
      );
    });

    it('a trial first seen late (feature enabled mid-trial) is picked up at its current stage, never with a welcome', () => {
      expect(slotKey(computeDueMessage(trial(30), at(days(9)), cfg())!)).toBe(
        'FOLLOW_UP:2',
      );
    });

    it('honours the configured interval', () => {
      expect(slotKey(computeDueMessage(trial(30), at(days(7)), cfg(7))!)).toBe(
        'FOLLOW_UP:1',
      );
      expect(computeDueMessage(trial(30), at(days(6.9)), cfg(7))).toBeNull();
    });

    it('is null for an invalid window and for a non-finite clock', () => {
      expect(
        computeDueMessage({ startsAt: START, endsAt: START }, START, cfg()),
      ).toBeNull();
      expect(computeDueMessage(t14, new Date('nope'), cfg())).toBeNull();
    });

    it('does not depend on the process time zone (dates are instants)', () => {
      const a = computeDueMessage(
        t14,
        new Date(START.getTime() + days(8)),
        cfg(),
      );
      const b = computeDueMessage(
        t14,
        new Date('2026-03-28T09:30:00.000Z'),
        cfg(),
      );
      expect(slotKey(a!)).toBe(slotKey(b!));
    });
  });

  describe('nextScheduledMessage — the admin "upcoming" column', () => {
    const t14 = trial(14);
    it('is the first message still to come', () => {
      expect(slotKey(nextScheduledMessage(t14, START, cfg())!)).toBe(
        'FOLLOW_UP:1',
      );
      expect(slotKey(nextScheduledMessage(t14, at(days(4)), cfg())!)).toBe(
        'FOLLOW_UP:2',
      ); // due now ≠ upcoming
      expect(slotKey(nextScheduledMessage(t14, at(days(9)), cfg())!)).toBe(
        'FINAL:0',
      );
    });
    it('is null once the last message has passed or the trial is over', () => {
      expect(nextScheduledMessage(t14, at(days(11)), cfg())).toBeNull();
      expect(nextScheduledMessage(t14, at(days(20)), cfg())).toBeNull();
    });
    it('is null for a welcome-only trial', () => {
      expect(nextScheduledMessage(trial(2), START, cfg())).toBeNull();
    });
  });

  describe('daysRemaining — server-side, rounded up, never negative', () => {
    const end = at(days(14));
    it.each<[string, Date, number]>([
      ['exactly 14 days left', START, 14],
      ['13 days and 1 ms left reads 14', at(days(1) - 1), 14],
      ['exactly 13 days left', at(days(1)), 13],
      ['half a day left', at(days(13.5)), 1],
      ['1 ms left reads 1 (still running)', at(days(14) - 1), 1],
      ['0 left at the end', end, 0],
      ['negative after the end', at(days(20)), 0],
    ])('%s', (_label, now, expected) => {
      expect(daysRemaining(end, now)).toBe(expected);
    });
    it('is 0 for a non-finite date', () => {
      expect(daysRemaining(new Date('nope'), START)).toBe(0);
    });
  });

  describe('elapsedPercent — the progress bar', () => {
    it('runs 0 → 100, clamped, whole numbers', () => {
      const t = trial(14);
      expect(elapsedPercent(t, START)).toBe(0);
      expect(elapsedPercent(t, at(days(7)))).toBe(50);
      expect(elapsedPercent(t, at(days(14)))).toBe(100);
      expect(elapsedPercent(t, at(-days(3)))).toBe(0);
      expect(elapsedPercent(t, at(days(99)))).toBe(100);
      expect(Number.isInteger(elapsedPercent(t, at(days(5))))).toBe(true);
    });
    it('is 0 for an invalid window', () => {
      expect(elapsedPercent({ startsAt: START, endsAt: START }, START)).toBe(0);
    });
  });

  describe('hasFinalMessage — the rule the schedule and the lifecycle sweep share', () => {
    it.each<[number, boolean]>([
      [1, false],
      [3, false], // D == F
      [4, true],
      [14, true],
    ])('%i-day trial → %s', (d, expected) => {
      expect(hasFinalMessage(trial(d))).toBe(expected);
    });
    it('agrees with buildTrialSchedule for every duration', () => {
      for (let d = 1; d <= 60; d++) {
        const hasFinalSlot = buildTrialSchedule(trial(d), cfg()).some(
          (s) => s.stage === 'FINAL',
        );
        expect(hasFinalSlot).toBe(hasFinalMessage(trial(d)));
      }
    });
    it('is false for an invalid window', () => {
      expect(hasFinalMessage({ startsAt: START, endsAt: START })).toBe(false);
    });
  });

  describe('trialDurationDays', () => {
    it('reads the length from the stored dates', () => {
      expect(trialDurationDays(trial(14))).toBe(14);
      expect(trialDurationDays(trial(30))).toBe(30);
      expect(trialDurationDays({ startsAt: START, endsAt: START })).toBe(0);
    });
  });

  describe('normalizeFollowUpIntervalDays', () => {
    it.each<[unknown, number]>([
      [4, 4],
      [2, 2],
      [14, 14],
      [1, 2],
      [0, 2],
      [-3, 2],
      [15, 14],
      [400, 14],
      [3.6, 4],
      ['7', 7],
      [Number.NaN, 4],
      [undefined, 4],
      [null, 2], // Number(null) === 0 → clamped to the minimum, never a crash
      ['abc', 4],
    ])('%p → %p', (raw, expected) => {
      expect(normalizeFollowUpIntervalDays(raw)).toBe(expected);
    });
  });

  describe('slotKey', () => {
    it('is the ledger identity without the subscription', () => {
      expect(slotKey({ stage: 'FOLLOW_UP', sequence: 3 })).toBe('FOLLOW_UP:3');
    });
  });
});
