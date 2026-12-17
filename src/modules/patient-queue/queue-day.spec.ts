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

describe('skip before arrival (NOT_ARRIVED)', () => {
  const skipped = (id: string, skippedAt: Date | number) => ({
    id,
    state: QueueState.NOT_ARRIVED,
    arrivedAt: null,
    movedToBackAt: typeof skippedAt === 'number' ? at(skippedAt) : skippedAt,
  });

  it('a NOT_ARRIVED entry still reads as EXPECTED — skipping never marks arrival', () => {
    expect(deriveAttendance(appt('a', 9), skipped('e', 8))).toBe('EXPECTED');
  });

  it('a patient skipped before arrival sits at the very bottom, in skip order; the others keep appointment order', () => {
    const rows = [
      { appointment: appt('skipFirst', 8), entry: skipped('e1', 7) },
      { appointment: appt('exp10', 10), entry: null },
      {
        appointment: appt('skipSecond', 9),
        entry: skipped('e2', new Date(at(7).getTime() + 30 * 60_000)),
      },
      { appointment: appt('exp11', 11), entry: null },
      {
        appointment: appt('w', 12),
        entry: entry('e3', QueueState.WAITING, 12),
      },
    ];
    const out = orderDayRows(rows, at(13));
    expect(out.map((o) => o.row.appointment.id)).toEqual([
      'w',
      'exp10',
      'exp11',
      'skipFirst',
      'skipSecond',
    ]);
    // Not arrived → no queue position, ever.
    expect(out.map((o) => o.position)).toEqual([1, null, null, null, null]);
  });

  it('after arrival they join the arrived patients BEHIND everyone who was not skipped — not at their appointment-time place', () => {
    const rows = [
      {
        // Appointment at 8 (earliest) but skipped → must NOT be first.
        appointment: appt('wasSkipped', 8),
        entry: {
          id: 'e1',
          state: QueueState.WAITING,
          arrivedAt: at(12),
          movedToBackAt: at(7),
        },
      },
      {
        appointment: appt('later', 11),
        entry: entry('e2', QueueState.WAITING, 11),
      },
      {
        appointment: appt('latest', 12),
        entry: entry('e3', QueueState.WAITING, 12),
      },
    ];
    const out = orderDayRows(rows, at(13));
    expect(out.map((o) => o.row.appointment.id)).toEqual([
      'later',
      'latest',
      'wasSkipped',
    ]);
    expect(out.map((o) => o.position)).toEqual([1, 2, 3]);
  });

  it('the relative order of the patients who were not skipped never changes', () => {
    const base = [
      { appointment: appt('a', 9), entry: entry('e1', QueueState.WAITING, 9) },
      {
        appointment: appt('b', 10),
        entry: entry('e2', QueueState.WAITING, 10),
      },
      {
        appointment: appt('c', 11),
        entry: entry('e3', QueueState.WAITING, 11),
      },
    ];
    const withSkip = [
      ...base,
      { appointment: appt('x', 8), entry: skipped('e4', 7) },
    ];
    const ids = (r: typeof base) =>
      orderDayRows(r, at(13)).map((o) => o.row.appointment.id);
    expect(ids(withSkip as never).filter((i) => i !== 'x')).toEqual(ids(base));
  });
});

describe('turn-status ordering (in-consultation on top, concluded at the bottom)', () => {
  const COMPLETED = AppointmentStatus.COMPLETED;
  const ids = (rows: ReturnType<typeof orderDayRows>) =>
    rows.map((o) => o.row.appointment.id);

  it('the patient being seen moves to the top even when they were booked later', () => {
    const rows = [
      { appointment: appt('w1', 9), entry: entry('e1', QueueState.WAITING, 9) },
      {
        appointment: appt('now', 10, AppointmentStatus.IN_PROGRESS),
        entry: entry('e2', QueueState.IN_CONSULTATION, 10),
      },
      { appointment: appt('w2', 11), entry: entry('e3', QueueState.WAITING, 11) },
    ];
    const out = orderDayRows(rows, at(12));
    expect(ids(out)).toEqual(['now', 'w1', 'w2']);
    expect(out.map((o) => o.position)).toEqual([1, 2, 3]);
  });

  it('a concluded turn sinks below everyone, expected patients included', () => {
    const rows = [
      { appointment: appt('done', 8, COMPLETED), entry: entry('e0', QueueState.COMPLETED, 8) },
      { appointment: appt('exp', 14), entry: null },
      { appointment: appt('w1', 9), entry: entry('e1', QueueState.WAITING, 9) },
    ];
    const out = orderDayRows(rows, at(12));
    expect(ids(out)).toEqual(['w1', 'exp', 'done']);
    expect(out[2].position).toBeNull();
  });

  it('several concluded turns: the latest finisher is last, and no time is rewritten', () => {
    const first = { ...entry('e1', QueueState.COMPLETED, 8), endedAt: at(9) };
    const second = { ...entry('e2', QueueState.COMPLETED, 8), endedAt: at(10) };
    const rows = [
      { appointment: appt('b', 8, COMPLETED), entry: second },
      { appointment: appt('a', 9, COMPLETED), entry: first },
    ];
    expect(ids(orderDayRows(rows, at(12)))).toEqual(['a', 'b']);
    expect(first.endedAt).toEqual(at(9));
    expect(second.arrivedAt).toEqual(at(8));
  });

  it('re-sorts on the next read when status changes: WAITING → IN_CONSULTATION → COMPLETED', () => {
    const board = (s1: QueueState, a1: AppointmentStatus) => [
      { appointment: appt('p1', 9, a1), entry: entry('e1', s1, 9) },
      { appointment: appt('p2', 10), entry: entry('e2', QueueState.WAITING, 10) },
    ];
    expect(ids(orderDayRows(board(QueueState.WAITING, AppointmentStatus.CONFIRMED), at(12)))).toEqual(['p1', 'p2']);
    expect(ids(orderDayRows(board(QueueState.IN_CONSULTATION, AppointmentStatus.IN_PROGRESS), at(12)))).toEqual(['p1', 'p2']);
    expect(ids(orderDayRows(board(QueueState.COMPLETED, COMPLETED), at(12)))).toEqual(['p2', 'p1']);
  });

  it('the board waiting time stops at Start consultation and stays frozen', () => {
    const started = {
      ...entry('e1', QueueState.IN_CONSULTATION, 9),
      startedAt: new Date(at(9).getTime() + 20 * 60_000),
    };
    const rows = [
      {
        appointment: appt('p1', 9, AppointmentStatus.IN_PROGRESS),
        entry: started,
      },
      {
        appointment: appt('p2', 10),
        entry: entry('e2', QueueState.WAITING, 10),
      },
    ];
    const wait = (now: Date) =>
      Object.fromEntries(
        orderDayRows(rows, now).map((r) => [
          r.row.appointment.id,
          r.waitingMinutes,
        ]),
      );
    expect(wait(at(11))).toEqual({ p1: 20, p2: 60 });
    // An hour later the patient with the doctor still shows 20; only p2 grows.
    expect(wait(at(12))).toEqual({ p1: 20, p2: 120 });
  });
});
