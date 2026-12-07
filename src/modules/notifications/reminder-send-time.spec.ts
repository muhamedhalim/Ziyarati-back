import {
  MIN_REMINDER_GAP_MS,
  planReminderSendTimes,
  reminderSendTime,
} from './reminder-send-time';

/**
 * Gap 10 (WhatsApp journey audit) — Settings reminders follow the same
 * 09:00–21:00 clinic-time window as the ready-made rules. Riyadh is UTC+3 with
 * no DST, so 09:00 local = 06:00Z and 21:00 local = 18:00Z.
 */
const RIYADH = 'Asia/Riyadh';
const at = (iso: string) => new Date(iso);
// "Now" for every plan: well before the appointments below.
const NOW = at('2026-12-01T09:00:00Z').getTime();

describe('reminderSendTime — quiet hours', () => {
  it('leaves a reminder that already falls inside 09:00–21:00 alone', () => {
    // 16:00 visit, 1 h before = 15:00 local.
    const start = at('2026-12-03T13:00:00Z');
    expect(reminderSendTime(start, 60, RIYADH)).toEqual(
      at('2026-12-03T12:00:00Z'),
    );
  });

  it('moves an early-morning reminder to 09:00 when that is still before the visit', () => {
    // 10:00 visit, 3 h before = 07:00 local -> 09:00 local.
    const start = at('2026-12-03T07:00:00Z');
    expect(reminderSendTime(start, 180, RIYADH)).toEqual(
      at('2026-12-03T06:00:00Z'),
    );
  });

  it('moves it to 20:59 the evening before when 09:00 would be too late', () => {
    // 08:00 visit, 1 h before = 07:00 local; 09:00 is after the visit.
    const start = at('2026-12-03T05:00:00Z');
    expect(reminderSendTime(start, 60, RIYADH)).toEqual(
      at('2026-12-02T17:59:00Z'),
    );
  });

  it('never lands exactly on the start: a 09:00 visit gets 20:59 the evening before', () => {
    const start = at('2026-12-03T06:00:00Z'); // 09:00 local
    expect(reminderSendTime(start, 180, RIYADH)).toEqual(
      at('2026-12-02T17:59:00Z'),
    );
  });

  it('pulls a late-evening reminder back to 20:59 the same evening', () => {
    // 23:30 visit, 1 h before = 22:30 local.
    const start = at('2026-12-03T20:30:00Z');
    expect(reminderSendTime(start, 60, RIYADH)).toEqual(
      at('2026-12-03T17:59:00Z'),
    );
  });

  it("uses the clinic's own timezone", () => {
    // 05:00Z is 05:00 in London (UTC+0 in December): 1 h before = 04:00 ->
    // 20:59 London the evening before. In Riyadh it would be 20:59 +03:00.
    const start = at('2026-12-03T05:00:00Z');
    expect(reminderSendTime(start, 60, 'Europe/London')).toEqual(
      at('2026-12-02T20:59:00Z'),
    );
  });
});

describe('planReminderSendTimes', () => {
  it('keeps every lead when none needs moving', () => {
    const start = at('2026-12-03T13:00:00Z'); // 16:00 local
    const plan = planReminderSendTimes(start, [1440, 180, 60], RIYADH, NOW);
    expect(plan.get(1440)).toEqual(at('2026-12-02T13:00:00Z'));
    expect(plan.get(180)).toEqual(at('2026-12-03T10:00:00Z'));
    expect(plan.get(60)).toEqual(at('2026-12-03T12:00:00Z'));
  });

  it('sends one reminder, not two, when quiet hours push two leads into the same slot', () => {
    // 08:00 visit: 3 h (05:00) and 1 h (07:00) both become 20:59 the evening
    // before. The shorter lead is kept; the 1-day one is unaffected.
    const start = at('2026-12-03T05:00:00Z');
    const plan = planReminderSendTimes(start, [1440, 180, 60], RIYADH, NOW);
    expect(plan.get(60)).toEqual(at('2026-12-02T17:59:00Z'));
    expect(plan.get(180)).toBeNull();
    expect(plan.get(1440)).toEqual(at('2026-12-02T06:00:00Z')); // 08:00 -> 09:00
  });

  it('also drops a lead that would land less than an hour from a kept one', () => {
    // 10:30 visit: 3 h = 07:30 -> 09:00; 1 h = 09:30. 30 minutes apart.
    const start = at('2026-12-03T07:30:00Z');
    const plan = planReminderSendTimes(start, [180, 60], RIYADH, NOW);
    expect(plan.get(60)).toEqual(at('2026-12-03T06:30:00Z'));
    expect(plan.get(180)).toBeNull();
    expect(MIN_REMINDER_GAP_MS).toBe(60 * 60_000);
  });

  it('FR-M005: a lead whose raw time has passed is not sent, even if a shift would fit', () => {
    // Booked at 08:00 local for 10:00: the 3 h reminder (07:00) is already
    // past; it is not revived at 09:00.
    const now = at('2026-12-03T05:00:00Z').getTime();
    const start = at('2026-12-03T07:00:00Z');
    const plan = planReminderSendTimes(start, [180, 60], RIYADH, now);
    expect(plan.get(180)).toBeNull();
    expect(plan.get(60)).toEqual(at('2026-12-03T06:00:00Z'));
  });

  it('does not send when the shifted (earlier) time has already passed', () => {
    // 22:00 local now, visit 08:00 tomorrow: the 1 h reminder would move to
    // 20:59 tonight, which is gone.
    const now = at('2026-12-02T19:00:00Z').getTime();
    const start = at('2026-12-03T05:00:00Z');
    expect(planReminderSendTimes(start, [60], RIYADH, now).get(60)).toBeNull();
  });

  it('is deterministic: the same input drops the same lead', () => {
    const start = at('2026-12-03T05:00:00Z');
    const a = planReminderSendTimes(start, [60, 180], RIYADH, NOW);
    const b = planReminderSendTimes(start, [180, 60, 180], RIYADH, NOW);
    expect([...a.entries()]).toEqual([...b.entries()]);
  });
});
