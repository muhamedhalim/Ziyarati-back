import { salesPeriods } from './sales-periods';

describe('salesPeriods', () => {
  it('mid-week: today vs yesterday, Mon..today vs the same weekdays last week, 1st..today vs same days last month', () => {
    // Wednesday 2033-03-16
    const p = salesPeriods('2033-03-16');
    expect(p.today).toEqual({ from: '2033-03-16', to: '2033-03-16', priorFrom: '2033-03-15', priorTo: '2033-03-15' });
    expect(p.week).toEqual({ from: '2033-03-14', to: '2033-03-16', priorFrom: '2033-03-07', priorTo: '2033-03-09' });
    expect(p.month).toEqual({ from: '2033-03-01', to: '2033-03-16', priorFrom: '2033-02-01', priorTo: '2033-02-16' });
  });

  it('on a Monday the week is one day long', () => {
    const p = salesPeriods('2033-03-14');
    expect(p.week).toMatchObject({ from: '2033-03-14', to: '2033-03-14', priorFrom: '2033-03-07', priorTo: '2033-03-07' });
  });

  it('on a Sunday the week is the full Mon..Sun', () => {
    const p = salesPeriods('2033-03-20');
    expect(p.week).toMatchObject({ from: '2033-03-14', to: '2033-03-20', priorFrom: '2033-03-07', priorTo: '2033-03-13' });
  });

  it('clamps the previous month to its length (31 March vs February)', () => {
    expect(salesPeriods('2033-03-31').month).toMatchObject({ priorFrom: '2033-02-01', priorTo: '2033-02-28' });
    expect(salesPeriods('2032-03-31').month).toMatchObject({ priorFrom: '2032-02-01', priorTo: '2032-02-29' });
  });

  it('crosses year boundaries (January compares with December; early-January week reaches into the old year)', () => {
    const p = salesPeriods('2033-01-03'); // Monday
    expect(p.month).toMatchObject({ from: '2033-01-01', priorFrom: '2032-12-01', priorTo: '2032-12-03' });
    expect(p.week).toMatchObject({ from: '2033-01-03', priorFrom: '2032-12-27' });
    expect(p.today.priorFrom).toBe('2033-01-02');
  });
});
