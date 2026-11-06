import { AppointmentStatus, QueueState } from '../../entities/enums';
import { deriveAttendance, orderDayRows } from './queue-day';

const at = (h: number) => new Date(Date.UTC(2026, 10, 11, h, 0, 0));
const appt = (id: string, h: number, status = AppointmentStatus.CONFIRMED) => ({
  id,
  startAt: at(h),
  status,
});
const entry = (id: string, state: QueueState, arrivedH: number) => ({
  id,
  state,
  arrivedAt: at(arrivedH),
});

describe('deriveAttendance', () => {
  it('no entry, confirmed → EXPECTED', () => {
    expect(deriveAttendance(appt('a', 9), null)).toBe('EXPECTED');
  });
  it('terminal appointment status wins over a live entry', () => {
    expect(
      deriveAttendance(
        appt('a', 9, AppointmentStatus.NO_SHOW),
        entry('e', QueueState.WAITING, 9),
      ),
    ).toBe(QueueState.NO_SHOW);
    expect(
      deriveAttendance(appt('a', 9, AppointmentStatus.COMPLETED), null),
    ).toBe(QueueState.COMPLETED);
  });
  it('live entry state wins', () => {
    expect(
      deriveAttendance(appt('a', 9), entry('e', QueueState.SKIPPED, 9)),
    ).toBe(QueueState.SKIPPED);
  });
  it('terminal entry on a confirmed appointment → EXPECTED', () => {
    expect(
      deriveAttendance(appt('a', 9), entry('e', QueueState.CANCELLED, 9)),
    ).toBe('EXPECTED');
  });
  it('IN_PROGRESS without entry → IN_CONSULTATION', () => {
    expect(
      deriveAttendance(appt('a', 9, AppointmentStatus.IN_PROGRESS), null),
    ).toBe(QueueState.IN_CONSULTATION);
  });
});

describe('orderDayRows', () => {
  it('arrived first by position, skipped has none, expected last', () => {
    const rows = [
      { appointment: appt('exp', 8), entry: null },
      {
        appointment: appt('skip', 9),
        entry: entry('e1', QueueState.SKIPPED, 9),
      },
      {
        appointment: appt('w2', 11),
        entry: entry('e2', QueueState.WAITING, 11),
      },
      {
        appointment: appt('w1', 10),
        entry: entry('e3', QueueState.WAITING, 10),
      },
    ];
    const out = orderDayRows(rows, at(12));
    expect(out.map((o) => o.row.appointment.id)).toEqual([
      'w1',
      'w2',
      'skip',
      'exp',
    ]);
    expect(out.map((o) => o.position)).toEqual([1, 2, null, null]);
  });
});
