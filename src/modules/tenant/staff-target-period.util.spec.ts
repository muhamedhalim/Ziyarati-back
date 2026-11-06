import { StaffTargetPeriod } from '../../entities/Staff/StaffTarget';
import { addDays, resolveStaffTargetPeriod } from './staff-target-period.util';

describe('resolveStaffTargetPeriod', () => {
  const RIYADH = 'Asia/Riyadh';

  it('daily = that local day, with tz-shifted instants', () => {
    const p = resolveStaffTargetPeriod(
      StaffTargetPeriod.DAILY,
      '2026-03-02',
      RIYADH,
    );
    expect([p.periodStart, p.periodEnd]).toEqual(['2026-03-02', '2026-03-02']);
    expect(p.start.toISOString()).toBe('2026-03-01T21:00:00.000Z');
    expect(p.end.toISOString()).toBe('2026-03-02T20:59:59.999Z');
  });

  it('weekly = Sunday..Saturday containing the date', () => {
    // 2026-03-01 is a Sunday.
    for (const day of ['2026-03-01', '2026-03-04', '2026-03-07']) {
      const p = resolveStaffTargetPeriod(StaffTargetPeriod.WEEKLY, day, 'UTC');
      expect([p.periodStart, p.periodEnd]).toEqual([
        '2026-03-01',
        '2026-03-07',
      ]);
    }
    const next = resolveStaffTargetPeriod(
      StaffTargetPeriod.WEEKLY,
      '2026-03-08',
      'UTC',
    );
    expect(next.periodStart).toBe('2026-03-08');
  });

  it('weekly crosses month and year boundaries', () => {
    const p = resolveStaffTargetPeriod(
      StaffTargetPeriod.WEEKLY,
      '2026-12-31',
      'UTC',
    );
    expect([p.periodStart, p.periodEnd]).toEqual(['2026-12-27', '2027-01-02']);
  });

  it('monthly handles 28/29/30/31-day months', () => {
    const m = (d: string) =>
      resolveStaffTargetPeriod(StaffTargetPeriod.MONTHLY, d, 'UTC').periodEnd;
    expect(m('2026-02-10')).toBe('2026-02-28');
    expect(m('2028-02-10')).toBe('2028-02-29');
    expect(m('2026-04-30')).toBe('2026-04-30');
    expect(m('2026-12-01')).toBe('2026-12-31');
  });

  it('a DST zone still yields exact local-midnight bounds', () => {
    // US spring-forward 2026-03-08: that local day is 23h long.
    const p = resolveStaffTargetPeriod(
      StaffTargetPeriod.DAILY,
      '2026-03-08',
      'America/New_York',
    );
    expect(p.end.getTime() - p.start.getTime() + 1).toBe(23 * 3_600_000);
  });

  it('addDays is pure calendar arithmetic', () => {
    expect(addDays('2026-03-01', -1)).toBe('2026-02-28');
    expect(addDays('2026-12-31', 1)).toBe('2027-01-01');
  });
});
