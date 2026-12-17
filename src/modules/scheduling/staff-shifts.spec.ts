import {
  addExtraOpenings,
  effectiveShifts,
  unionShifts,
  weeklyEffectiveShifts,
} from './staff-shifts';
import {
  BranchHoursRow,
  branchOpenWindowsForWeekday,
  branchWeek,
} from './branch-hours';

const shift = (start: string, end: string, day = 0) => ({
  day_of_week: day,
  start_time: `${start}:00`,
  end_time: `${end}:00`,
});
const open = (day: number, start: string, end: string): BranchHoursRow => ({
  ...shift(start, end, day),
  is_closed: false,
});
const at = (hhmm: string) => new Date(`2026-12-20T${hhmm}:00.000Z`);
const iv = (start: string, end: string) => ({ start: at(start), end: at(end) });

describe('effectiveShifts — one configured shift is one shift everywhere', () => {
  it('a branch that closes at midday trims the shift, it does not create a second one', () => {
    const branch = branchOpenWindowsForWeekday(
      [open(0, '09:00', '13:00'), open(0, '16:00', '21:00')],
      0,
    );
    expect(effectiveShifts([shift('09:00', '21:00')], branch)).toEqual([
      {
        start: '09:00',
        end: '21:00',
        windows: [
          { start: '09:00', end: '13:00' },
          { start: '16:00', end: '21:00' },
        ],
      },
    ]);
  });

  it('touching branch windows are one opening: the shift is not cut at 13:00', () => {
    const branch = branchOpenWindowsForWeekday(
      [open(0, '13:00', '17:00'), open(0, '09:00', '13:00')],
      0,
    );
    expect(branch).toEqual([{ start: 540, end: 1020 }]);
    expect(
      effectiveShifts([shift('09:00', '17:00')], branch)[0].windows,
    ).toEqual([{ start: '09:00', end: '17:00' }]);
  });

  it('duplicate and overlapping stored rows are one shift', () => {
    expect(
      effectiveShifts(
        [
          shift('10:00', '18:00'),
          shift('09:00', '17:00'),
          shift('09:00', '17:00'),
        ],
        null,
      ),
    ).toEqual([
      {
        start: '09:00',
        end: '18:00',
        windows: [{ start: '09:00', end: '18:00' }],
      },
    ]);
  });

  it('two entered shifts stay two, also when they touch', () => {
    const starts = (rows: ReturnType<typeof shift>[]) =>
      effectiveShifts(rows, null).map((s) => s.start);
    expect(starts([shift('16:00', '20:00'), shift('08:00', '12:00')])).toEqual([
      '08:00',
      '16:00',
    ]);
    expect(starts([shift('09:00', '12:00'), shift('12:00', '17:00')])).toEqual([
      '09:00',
      '12:00',
    ]);
  });

  it('a shift outside the branch hours, and a degenerate row, are not shifts', () => {
    const branch = branchOpenWindowsForWeekday([open(0, '09:00', '12:00')], 0);
    expect(
      effectiveShifts(
        [shift('13:00', '17:00'), shift('10:00', '10:00')],
        branch,
      ),
    ).toEqual([]);
  });

  it('does not modify its input', () => {
    const rows = [shift('09:00', '12:00'), shift('11:00', '13:00')];
    const copy = structuredClone(rows);
    effectiveShifts(rows, null);
    expect(rows).toEqual(copy);
  });
});

describe('weeklyEffectiveShifts / branchWeek', () => {
  it('leaves out a weekday the configured branch is closed on', () => {
    const week = weeklyEffectiveShifts(
      [shift('09:00', '12:00', 1), shift('09:00', '12:00', 5)],
      [open(1, '08:00', '20:00')],
    );
    expect(week.map((d) => d.dayOfWeek)).toEqual([1]);
  });

  it('branchWeek: unlisted day closed; no rows at all = not configured', () => {
    expect(
      branchWeek([open(1, '08:00', '20:00')]).map((d) => d.status),
    ).toEqual([
      'CLOSED',
      'OPEN',
      'CLOSED',
      'CLOSED',
      'CLOSED',
      'CLOSED',
      'CLOSED',
    ]);
    expect(new Set(branchWeek([]).map((d) => d.status))).toEqual(
      new Set(['NOT_CONFIGURED']),
    );
  });
});

describe('addExtraOpenings — calendar slots', () => {
  const day = [[iv('09:00', '17:00')]];

  it('an opening inside a shift adds nothing', () => {
    expect(
      addExtraOpenings(day, [iv('10:00', '12:00'), iv('10:00', '12:00')]),
    ).toEqual(day);
  });
  it('an opening that overlaps or touches a shift extends it', () => {
    expect(addExtraOpenings(day, [iv('16:00', '19:00')])).toEqual([
      [iv('09:00', '19:00')],
    ]);
    expect(addExtraOpenings(day, [iv('17:00', '19:00')])).toEqual([
      [iv('09:00', '19:00')],
    ]);
  });
  it('a separate opening is its own shift, in time order, once', () => {
    expect(
      addExtraOpenings(day, [
        iv('19:00', '21:00'),
        iv('19:00', '21:00'),
        iv('06:00', '07:00'),
      ]),
    ).toEqual([
      [iv('06:00', '07:00')],
      [iv('09:00', '17:00')],
      [iv('19:00', '21:00')],
    ]);
  });
  it('filling the branch break inside a shift keeps it one shift', () => {
    expect(
      addExtraOpenings(
        [[iv('09:00', '13:00'), iv('16:00', '21:00')]],
        [iv('13:00', '16:00')],
      ),
    ).toEqual([[iv('09:00', '21:00')]]);
  });
});

describe('unionShifts — any available doctor', () => {
  it('overlapping doctors are one working period; a separate one stays separate', () => {
    expect(
      unionShifts([
        [iv('12:00', '15:00')],
        [iv('09:00', '13:00')],
        [iv('18:00', '20:00')],
      ]),
    ).toEqual([[iv('09:00', '15:00')], [iv('18:00', '20:00')]]);
  });
  it("a shift spanning another doctor's break absorbs both halves", () => {
    expect(
      unionShifts([
        [iv('09:00', '12:00'), iv('16:00', '20:00')],
        [iv('10:00', '17:00')],
      ]),
    ).toEqual([[iv('09:00', '20:00')]]);
  });
});
