import { AppointmentStatus, QueueState } from '../../entities/enums';
import { orderQueueEntries } from './queue-ordering';

/**
 * The daily board is DERIVED at read time from the day's appointments, LEFT-
 * joined to `queue_entries`. `EXPECTED` is a view-only value (the patient has
 * not arrived yet) — it is never stored on a queue entry.
 */
export type QueueAttendance = QueueState | 'EXPECTED';

/** States of a queue entry that are still "live" (not terminal). */
const LIVE_STATES: readonly QueueState[] = [
  QueueState.WAITING,
  QueueState.CALLED,
  QueueState.IN_CONSULTATION,
  QueueState.SKIPPED,
];

export interface DayAppointmentInput {
  id: string;
  startAt: Date;
  status: AppointmentStatus;
}

export interface DayEntryInput {
  id: string;
  state: QueueState;
  arrivedAt: Date | null;
  movedToBackAt?: Date | null;
  /** When the turn concluded; orders concluded rows and ends a wait that never reached a start. */
  endedAt?: Date | null;
  /** When the consultation started: the waiting time stops here. */
  startedAt?: Date | null;
}

/**
 * Attendance of one appointment on the board.
 *  - the appointment's terminal status wins (COMPLETED / NO_SHOW);
 *  - otherwise a LIVE entry's state wins;
 *  - IN_PROGRESS with no live entry is shown as IN_CONSULTATION;
 *  - anything else is EXPECTED.
 */
export function deriveAttendance(
  appointment: DayAppointmentInput,
  entry: DayEntryInput | null,
): QueueAttendance {
  if (appointment.status === AppointmentStatus.COMPLETED) {
    return QueueState.COMPLETED;
  }
  if (appointment.status === AppointmentStatus.NO_SHOW) {
    return QueueState.NO_SHOW;
  }
  if (entry && LIVE_STATES.includes(entry.state)) {
    return entry.state;
  }
  if (appointment.status === AppointmentStatus.IN_PROGRESS) {
    return QueueState.IN_CONSULTATION;
  }
  return 'EXPECTED';
}

/** When a NOT_ARRIVED patient was skipped (ms), else null. */
function skippedAt(entry: DayEntryInput | null): number | null {
  return entry && entry.state === QueueState.NOT_ARRIVED && entry.movedToBackAt
    ? entry.movedToBackAt.getTime()
    : null;
}

export interface DayRowDraft {
  appointment: DayAppointmentInput;
  entry: DayEntryInput | null;
}

export interface DayRowOrdered<T extends DayRowDraft> {
  row: T;
  attendance: QueueAttendance;
  /** 1-based position among arrived active patients; null otherwise. */
  position: number | null;
  waitingMinutes: number;
}

/**
 * Orders the day's rows: arrived/active patients first (by appointment start,
 * then arrival — the existing `orderQueueEntries` policy, which gives SKIPPED
 * no position so a skipped patient is never "next"), then everyone else by
 * appointment start. EXPECTED rows never carry a position.
 */
export function orderDayRows<T extends DayRowDraft>(
  rows: T[],
  now: Date = new Date(),
): DayRowOrdered<T>[] {
  const withAttendance = rows.map((row) => ({
    row,
    attendance: deriveAttendance(row.appointment, row.entry),
  }));

  // Arrived patients (anything backed by a live/active attendance) are ordered
  // by the shared policy; the rest keep appointment-start order.
  const arrived = withAttendance.filter(
    (r) => r.attendance !== 'EXPECTED' && r.row.entry !== null,
  );
  const ordered = orderQueueEntries(
    arrived.map((r) => ({
      id: r.row.appointment.id,
      state: r.attendance as QueueState,
      appointmentStartAt: r.row.appointment.startAt,
      arrivedAt: (r.row.entry as DayEntryInput).arrivedAt,
      movedToBackAt: (r.row.entry as DayEntryInput).movedToBackAt ?? null,
      endedAt: (r.row.entry as DayEntryInput).endedAt ?? null,
      startedAt: (r.row.entry as DayEntryInput).startedAt ?? null,
    })),
    now,
  );
  const meta = new Map(ordered.map((o) => [o.entry.id, o]));

  const result: DayRowOrdered<T>[] = withAttendance.map((r) => {
    const o = meta.get(r.row.appointment.id);
    return {
      row: r.row,
      attendance: r.attendance,
      position: o ? o.position : null,
      waitingMinutes: o ? o.waitingMinutes : 0,
    };
  });

  // Live line first (in-consultation on top), then patients still expected,
  // and concluded turns (completed / no-show / cancelled) closing the board.
  const rank = (r: DayRowOrdered<T>): number =>
    r.position !== null
      ? 0
      : r.attendance === QueueState.SKIPPED
        ? 1
        : r.attendance === 'EXPECTED'
          ? 2
          : 3;

  return result.sort((a, b) => {
    const ra = rank(a);
    const rb = rank(b);
    if (ra !== rb) return ra - rb;
    if (ra === 0) return (a.position as number) - (b.position as number);
    if (ra === 2) {
      // Not arrived: a patient skipped before arrival sits at the very bottom,
      // in the order they were skipped; everyone else keeps appointment order.
      const ba = skippedAt(a.row.entry);
      const bb = skippedAt(b.row.entry);
      if ((ba === null) !== (bb === null)) return ba === null ? -1 : 1;
      if (ba !== null && bb !== null && ba !== bb) return ba - bb;
    }
    if (ra === 3) {
      // Concluded: the latest finisher is last. Read-only — no time is written.
      const ea = (a.row.entry?.endedAt ?? a.row.appointment.startAt).getTime();
      const eb = (b.row.entry?.endedAt ?? b.row.appointment.startAt).getTime();
      if (ea !== eb) return ea - eb;
    }
    const d =
      a.row.appointment.startAt.getTime() - b.row.appointment.startAt.getTime();
    if (d !== 0) return d;
    return a.row.appointment.id < b.row.appointment.id ? -1 : 1;
  });
}
