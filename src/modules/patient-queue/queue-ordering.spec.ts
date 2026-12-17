import { QueueState } from '../../entities/enums';
import {
  orderQueueEntries,
  waitingMinutesFor,
  type OrderableQueueEntry,
} from './queue-ordering';

const entry = (
  id: string,
  state: QueueState,
  startHhmm: string,
  arrivedHhmm: string,
): OrderableQueueEntry => ({
  id,
  state,
  appointmentStartAt: new Date(`2032-04-14T${startHhmm}:00.000Z`),
  arrivedAt: new Date(`2032-04-14T${arrivedHhmm}:00.000Z`),
});

describe('orderQueueEntries (T171, FR-Q008)', () => {
  it('orders by appointment.start_at first', () => {
    const b = entry('b', QueueState.WAITING, '10:00', '09:00');
    const a = entry('a', QueueState.WAITING, '09:00', '09:30');
    const result = orderQueueEntries([b, a]);
    expect(result.map((r) => r.entry.id)).toEqual(['a', 'b']);
    expect(result.map((r) => r.position)).toEqual([1, 2]);
  });

  it('breaks a tied appointment start_at by arrived_at', () => {
    const late = entry('late', QueueState.WAITING, '09:00', '09:10');
    const early = entry('early', QueueState.WAITING, '09:00', '09:00');
    const result = orderQueueEntries([late, early]);
    expect(result.map((r) => r.entry.id)).toEqual(['early', 'late']);
  });

  it('breaks an equal start_at AND arrived_at tie deterministically by id', () => {
    const b = entry('b-entry', QueueState.WAITING, '09:00', '09:00');
    const a = entry('a-entry', QueueState.WAITING, '09:00', '09:00');
    const first = orderQueueEntries([b, a]).map((r) => r.entry.id);
    const second = orderQueueEntries([a, b]).map((r) => r.entry.id);
    expect(first).toEqual(second);
    expect(first).toEqual(['a-entry', 'b-entry']);
  });

  it('excludes SKIPPED and terminal states from the active order (position: null)', () => {
    const waiting = entry('waiting', QueueState.WAITING, '09:00', '08:50');
    const skipped = entry('skipped', QueueState.SKIPPED, '09:05', '08:40');
    const completed = entry(
      'completed',
      QueueState.COMPLETED,
      '08:00',
      '07:50',
    );
    const cancelled = entry(
      'cancelled',
      QueueState.CANCELLED,
      '08:30',
      '08:20',
    );
    const noShow = entry('no-show', QueueState.NO_SHOW, '08:45', '08:35');

    const result = orderQueueEntries([
      waiting,
      skipped,
      completed,
      cancelled,
      noShow,
    ]);
    const byId = new Map(result.map((r) => [r.entry.id, r.position]));
    expect(byId.get('waiting')).toBe(1);
    expect(byId.get('skipped')).toBeNull();
    expect(byId.get('completed')).toBeNull();
    expect(byId.get('cancelled')).toBeNull();
    expect(byId.get('no-show')).toBeNull();
  });

  it('position updates when an entry changes state — a called entry drops out and the next waiting entry advances', () => {
    const first = entry('first', QueueState.WAITING, '09:00', '08:50');
    const second = entry('second', QueueState.WAITING, '09:10', '08:55');

    const before = orderQueueEntries([first, second]);
    expect(before.map((r) => r.position)).toEqual([1, 2]);

    // `first` is now COMPLETED (left the active order) — `second` must move
    // from position 2 to position 1 without anything being renumbered by hand.
    const completedFirst = { ...first, state: QueueState.COMPLETED };
    const after = orderQueueEntries([completedFirst, second]);
    const byId = new Map(after.map((r) => [r.entry.id, r.position]));
    expect(byId.get('first')).toBeNull();
    expect(byId.get('second')).toBe(1);
  });

  it('computes a still-waiting patient waitingMinutes relative to the supplied `now`', () => {
    const now = new Date('2032-04-14T09:30:00.000Z');
    const waiting = entry('waiting', QueueState.WAITING, '09:00', '09:00');
    const result = orderQueueEntries([waiting], now);
    expect(result[0].waitingMinutes).toBe(30);
  });
  it('Skip: a moved-to-back entry sorts after the others, keeps its state, latest skip is last', () => {
    const a = {
      ...entry('a', QueueState.WAITING, '09:00', '08:50'),
      movedToBackAt: new Date('2032-04-14T09:05:00.000Z'),
    };
    const b = entry('b', QueueState.CALLED, '09:10', '08:55');
    const c = entry('c', QueueState.WAITING, '09:20', '09:00');
    const r = orderQueueEntries([a, b, c]);
    expect(r.map((x) => x.entry.id)).toEqual(['b', 'c', 'a']);
    expect(r.map((x) => x.position)).toEqual([1, 2, 3]);
    expect(r[2].entry.state).toBe(QueueState.WAITING);
    const b2 = { ...b, movedToBackAt: new Date('2032-04-14T09:06:00.000Z') };
    expect(orderQueueEntries([a, b2, c]).map((x) => x.entry.id)).toEqual([
      'c',
      'a',
      'b',
    ]);
  });

  it('Skip never moves an in-consultation entry behind waiting ones', () => {
    const a = {
      ...entry('a', QueueState.IN_CONSULTATION, '09:00', '08:50'),
      movedToBackAt: new Date('2032-04-14T09:05:00.000Z'),
    };
    const b = entry('b', QueueState.WAITING, '09:10', '08:55');
    expect(orderQueueEntries([b, a]).map((x) => x.entry.id)).toEqual([
      'a',
      'b',
    ]);
  });
});

describe('orderQueueEntries — turn tiers', () => {
  it('in-consultation first; concluded last by end time; positions only for the live line', () => {
    const a = entry('a-wait', QueueState.WAITING, '09:00', '08:50');
    const b = entry('b-live', QueueState.IN_CONSULTATION, '10:00', '09:30');
    const c = {
      ...entry('c-done', QueueState.COMPLETED, '08:00', '07:50'),
      endedAt: new Date('2032-04-14T09:00:00.000Z'),
    };
    const d = {
      ...entry('d-done', QueueState.COMPLETED, '07:00', '06:50'),
      endedAt: new Date('2032-04-14T09:30:00.000Z'),
    };
    const r = orderQueueEntries([c, a, d, b]);
    expect(r.map((x) => x.entry.id)).toEqual(['b-live', 'a-wait', 'c-done', 'd-done']);
    expect(r.map((x) => x.position)).toEqual([1, 2, null, null]);
  });
});

describe('waitingMinutesFor — check-in → "Start consultation"', () => {
  const at = (hhmm: string) => new Date(`2032-04-14T${hhmm}:00.000Z`);
  const now = at('10:00');

  it.each([QueueState.WAITING, QueueState.CALLED, QueueState.SKIPPED])(
    'a %s patient keeps counting until now',
    (state) => {
      expect(waitingMinutesFor({ state, arrivedAt: at('09:20') }, now)).toBe(
        40,
      );
    },
  );

  it('stops at the consultation start: an in-consultation patient no longer accrues wait', () => {
    const e = {
      state: QueueState.IN_CONSULTATION,
      arrivedAt: at('09:00'),
      startedAt: at('09:25'),
    };
    expect(waitingMinutesFor(e, now)).toBe(25);
    // The same entry read an hour later shows the same wait — it is frozen.
    expect(waitingMinutesFor(e, at('11:00'))).toBe(25);
  });

  it('a completed visit keeps the check-in → start wait, not check-in → end', () => {
    expect(
      waitingMinutesFor(
        {
          state: QueueState.COMPLETED,
          arrivedAt: at('09:00'),
          startedAt: at('09:10'),
          endedAt: at('09:40'),
        },
        now,
      ),
    ).toBe(10);
  });

  it('a turn that ended without a start (no-show / swept) stops at its end', () => {
    expect(
      waitingMinutesFor(
        {
          state: QueueState.NO_SHOW,
          arrivedAt: at('09:00'),
          endedAt: at('09:45'),
        },
        now,
      ),
    ).toBe(45);
  });

  it('a legacy in-consultation row with no start time reports 0, never a growing figure', () => {
    expect(
      waitingMinutesFor(
        { state: QueueState.IN_CONSULTATION, arrivedAt: at('09:00') },
        now,
      ),
    ).toBe(0);
  });

  it('no arrival → 0; clock skew (start before check-in) → clamped to 0', () => {
    expect(
      waitingMinutesFor({ state: QueueState.WAITING, arrivedAt: null }, now),
    ).toBe(0);
    expect(
      waitingMinutesFor(
        {
          state: QueueState.IN_CONSULTATION,
          arrivedAt: at('09:00'),
          startedAt: at('08:59'),
        },
        now,
      ),
    ).toBe(0);
  });

  it('orderQueueEntries uses it: the in-consultation row shows its frozen wait', () => {
    const r = orderQueueEntries(
      [
        {
          ...entry('seen', QueueState.IN_CONSULTATION, '09:00', '09:00'),
          startedAt: at('09:15'),
        },
        entry('waiting', QueueState.WAITING, '09:30', '09:30'),
      ],
      now,
    );
    const byId = Object.fromEntries(
      r.map((x) => [x.entry.id, x.waitingMinutes]),
    );
    expect(byId).toEqual({ seen: 15, waiting: 30 });
  });
});
