import { currentPeriodMonth } from './ai.constants';

describe('ai.constants', () => {
  it('currentPeriodMonth is the SAUDI month, formatted YYYY-MM', () => {
    expect(currentPeriodMonth(new Date('2026-06-09T00:00:00Z'))).toBe('2026-06');
    // 20:59Z on 31 Dec is 23:59 in Riyadh; 21:00Z is already 1 Jan there.
    expect(currentPeriodMonth(new Date('2026-12-31T20:59:59Z'))).toBe('2026-12');
    expect(currentPeriodMonth(new Date('2026-12-31T23:59:59Z'))).toBe('2027-01');
  });
});
