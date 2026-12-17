import type { StaffDayRoster } from '../../src/modules/staff/staff-schedule.service';

/**
 * One staff member as `StaffScheduleService.getAvailability` reports them, for a
 * spec that stubs it: each window is one shift lying wholly inside branch hours.
 */
export const rosterEntry = (
  staffId: string,
  windows: { start: string; end: string }[],
): StaffDayRoster => ({
  staffId,
  professionalTitle: null,
  shifts: windows.map((w) => ({ ...w, windows: [w] })),
  windows,
});
