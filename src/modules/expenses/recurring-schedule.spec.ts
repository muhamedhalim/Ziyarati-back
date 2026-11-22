import { dueOccurrences, MAX_CATCH_UP_OCCURRENCES, recurringSourceKey } from './recurring-schedule';

const monthly = (over: Partial<Parameters<typeof dueOccurrences>[0]> = {}) => ({
  frequency: 'MONTHLY' as const,
  dayOfPeriod: 5,
  startOn: '2026-09-01',
  endOn: null,
  ...over,
});

describe('dueOccurrences (FR-014)', () => {
  it('a monthly rule has one occurrence per month up to today, on its day of period', () => {
    expect(dueOccurrences(monthly(), '2026-11-21')).toEqual([
      { period: '2026-09', date: '2026-09-05' },
      { period: '2026-10', date: '2026-10-05' },
      { period: '2026-11', date: '2026-11-05' },
    ]);
  });

  it('an occurrence later in the current month is not due yet', () => {
    expect(dueOccurrences(monthly({ dayOfPeriod: 28 }), '2026-11-21').map((o) => o.period)).toEqual([
      '2026-09',
      '2026-10',
    ]);
  });

  it('an occurrence before the start date is skipped', () => {
    expect(
      dueOccurrences(monthly({ startOn: '2026-09-10', dayOfPeriod: 5 }), '2026-10-31').map((o) => o.period),
    ).toEqual(['2026-10']);
  });

  it('quarterly and yearly rules are anchored to the start month', () => {
    const quarterly = dueOccurrences(
      { frequency: 'QUARTERLY', dayOfPeriod: 15, startOn: '2026-02-01', endOn: null },
      '2026-12-31',
    );
    expect(quarterly.map((o) => o.period)).toEqual(['2026-02', '2026-05', '2026-08', '2026-11']);
    const yearly = dueOccurrences(
      { frequency: 'YEARLY', dayOfPeriod: 1, startOn: '2024-03-01', endOn: null },
      '2026-12-31',
    );
    expect(yearly.map((o) => o.period)).toEqual(['2024-03', '2025-03', '2026-03']);
  });

  it('stops at the end date', () => {
    expect(
      dueOccurrences(monthly({ endOn: '2026-10-05' }), '2026-12-31').map((o) => o.period),
    ).toEqual(['2026-09', '2026-10']);
  });

  it('skips periods already generated (the last generated period is only a hint)', () => {
    expect(dueOccurrences(monthly(), '2026-11-21', '2026-10').map((o) => o.period)).toEqual(['2026-11']);
  });

  it('catches up after a missed run, bounded per run', () => {
    const many = dueOccurrences(monthly({ startOn: '2018-01-01' }), '2026-11-21');
    expect(many).toHaveLength(MAX_CATCH_UP_OCCURRENCES);
    expect(many[0].period).toBe('2018-01');
  });

  it('crosses a year boundary correctly', () => {
    expect(
      dueOccurrences(monthly({ startOn: '2026-11-01' }), '2027-02-10').map((o) => o.period),
    ).toEqual(['2026-11', '2026-12', '2027-01', '2027-02']);
  });

  it('nothing is due before the rule starts', () => {
    expect(dueOccurrences(monthly({ startOn: '2027-01-01' }), '2026-11-21')).toEqual([]);
  });

  it('the source key names the rule and the period', () => {
    expect(recurringSourceKey('rule-1', '2026-11')).toBe('recurring:rule-1:2026-11');
  });
});
