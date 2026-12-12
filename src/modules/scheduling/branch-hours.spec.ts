import {
  BranchHoursRow,
  branchOpenWindowsForWeekday,
  isOpenAt,
  weekdayOfYmd,
} from './branch-hours';

const row = (
  day: number,
  start: string,
  end: string,
  closed = false,
): BranchHoursRow => ({
  day_of_week: day,
  start_time: start,
  end_time: end,
  is_closed: closed,
});

const SUN_TO_THU = [0, 1, 2, 3, 4].map((d) => row(d, '09:00:00', '17:00:00'));

describe('branchOpenWindowsForWeekday — the one meaning of branch hours', () => {
  it('no rows at all = not configured (null), never "closed"', () => {
    expect(branchOpenWindowsForWeekday([], 0)).toBeNull();
  });

  it('a listed day returns its windows, sorted', () => {
    const rows = [row(0, '16:00', '20:00'), row(0, '09:00', '12:00')];
    expect(branchOpenWindowsForWeekday(rows, 0)).toEqual([
      { start: 540, end: 720 },
      { start: 960, end: 1200 },
    ]);
  });

  it('once any hours exist, an UNLISTED weekday is closed (Friday)', () => {
    expect(branchOpenWindowsForWeekday(SUN_TO_THU, 5)).toEqual([]);
  });

  it('an explicit closed row closes its whole day, even next to an open row', () => {
    const rows = [row(0, '09:00', '17:00'), row(0, '00:00', '00:01', true)];
    expect(branchOpenWindowsForWeekday(rows, 0)).toEqual([]);
  });

  it('a legacy overnight window covers the rest of its day and the head of the next', () => {
    const rows = [row(0, '22:00', '02:00')];
    expect(branchOpenWindowsForWeekday(rows, 0)).toEqual([
      { start: 1320, end: 1440 },
    ]);
    expect(branchOpenWindowsForWeekday(rows, 1)).toEqual([
      { start: 0, end: 120 },
    ]);
  });
});

describe('weekdayOfYmd', () => {
  it('reads the weekday from the date parts (2026-01-04 is a Sunday)', () => {
    expect(weekdayOfYmd('2026-01-04')).toBe(0);
    expect(weekdayOfYmd('2026-01-09')).toBe(5);
  });
});

describe('isOpenAt agrees with branchOpenWindowsForWeekday', () => {
  const riyadh = (iso: string) => new Date(`${iso}+03:00`);
  it('closed on a day that has both an open and a closed row', () => {
    const rows = [row(0, '09:00', '17:00'), row(0, '09:00', '17:00', true)];
    expect(isOpenAt(rows, 'Asia/Riyadh', riyadh('2026-01-04T10:00:00'))).toBe(
      false,
    );
  });
});
