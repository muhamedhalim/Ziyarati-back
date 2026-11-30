import { compare, resolveRange, startOfDashboardDay } from './dashboard-range';
import { MAX_RANGE_DAYS } from './dashboard.constants';

const DAY = 86_400_000;
// 10:00 UTC (13:00 Riyadh) — mid-day, so "today so far" is a partial day.
// Riyadh midnight is 21:00 UTC the evening before.
const NOW = new Date('2026-11-07T10:00:00.000Z');

describe('resolveRange', () => {
  it('today: from Saudi midnight to now, compared with yesterday up to the SAME time of day', () => {
    const r = resolveRange({ range: 'today' }, NOW);
    expect(r.from.toISOString()).toBe('2026-11-06T21:00:00.000Z');
    expect(r.to.toISOString()).toBe('2026-11-07T10:00:00.000Z');
    // Not 2026-11-06T14:00 → 2026-11-07T00:00 (the tail of yesterday): an
    // operator reading "+20% vs yesterday" at 10:00 means the first ten hours.
    expect(r.previousFrom.toISOString()).toBe('2026-11-05T21:00:00.000Z');
    expect(r.previousTo.toISOString()).toBe('2026-11-06T10:00:00.000Z');
    expect(r.bucket).toBe('day');
  });

  it('today at exactly midnight is an empty window compared with an empty window', () => {
    const midnight = new Date('2026-11-06T21:00:00.000Z'); // 00:00 Riyadh
    const r = resolveRange({ range: 'today' }, midnight);
    expect(r.to.getTime() - r.from.getTime()).toBe(0);
    expect(r.previousTo.getTime() - r.previousFrom.getTime()).toBe(0);
  });

  it.each([
    ['7d', 7],
    ['30d', 30],
    ['90d', 90],
  ] as const)(
    '%s: rolling window ending now, previous window immediately before it',
    (range, days) => {
      const r = resolveRange({ range }, NOW);
      expect(r.to).toEqual(NOW);
      expect(r.from.getTime()).toBe(NOW.getTime() - days * DAY);
      expect(r.previousTo).toEqual(r.from);
      expect(r.previousFrom.getTime()).toBe(NOW.getTime() - 2 * days * DAY);
    },
  );

  it('defaults to 30 days when no range is given', () => {
    const r = resolveRange({}, NOW);
    expect(r.from.getTime()).toBe(NOW.getTime() - 30 * DAY);
  });

  it('custom from/to wins over a preset and is half-open', () => {
    const r = resolveRange(
      {
        range: 'today',
        from: '2026-10-01T00:00:00.000Z',
        to: '2026-11-01T00:00:00.000Z',
      },
      NOW,
    );
    expect(r.from.toISOString()).toBe('2026-10-01T00:00:00.000Z');
    expect(r.to.toISOString()).toBe('2026-11-01T00:00:00.000Z');
    // A custom window keeps the rolling comparison even when `range=today` rides along.
    expect(r.previousTo.toISOString()).toBe('2026-10-01T00:00:00.000Z');
    expect(r.previousFrom.toISOString()).toBe('2026-08-31T00:00:00.000Z');
  });

  it('rejects an inverted, empty or over-long custom window', () => {
    expect(() =>
      resolveRange(
        { from: '2026-11-02T00:00:00Z', to: '2026-11-01T00:00:00Z' },
        NOW,
      ),
    ).toThrow();
    expect(() =>
      resolveRange(
        { from: '2026-11-01T00:00:00Z', to: '2026-11-01T00:00:00Z' },
        NOW,
      ),
    ).toThrow();
    const from = new Date('2025-01-01T00:00:00Z');
    const to = new Date(from.getTime() + (MAX_RANGE_DAYS + 1) * DAY);
    expect(() =>
      resolveRange({ from: from.toISOString(), to: to.toISOString() }, NOW),
    ).toThrow();
  });

  it('caps the trend at a legible bucket width', () => {
    const from = '2025-11-07T00:00:00.000Z';
    const to = '2026-11-07T00:00:00.000Z';
    expect(resolveRange({ from, to }, NOW).bucket).toBe('week');
    expect(resolveRange({ range: '90d' }, NOW).bucket).toBe('day');
  });

  it('startOfDashboardDay is the Saudi day start, whatever the host timezone', () => {
    // 23:59 UTC on the 7th is already 02:59 on the 8th in Riyadh.
    expect(
      startOfDashboardDay(new Date('2026-11-07T23:59:59.999Z')).toISOString(),
    ).toBe('2026-11-07T21:00:00.000Z');
    expect(
      startOfDashboardDay(new Date('2026-11-07T20:59:59.999Z')).toISOString(),
    ).toBe('2026-11-06T21:00:00.000Z');
  });
});

describe('compare', () => {
  it('never invents a percentage over a zero denominator', () => {
    expect(compare('newTenants', 3, 0)).toMatchObject({
      state: 'new',
      percent: null,
      delta: 3,
    });
    expect(compare('newTenants', 0, 0)).toMatchObject({
      state: 'none',
      percent: null,
      delta: 0,
    });
  });

  it('reports a real change to one decimal, signed', () => {
    expect(compare('newTenants', 15, 10)).toMatchObject({
      state: 'changed',
      percent: 50,
    });
    expect(compare('newTenants', 2, 3)).toMatchObject({
      state: 'changed',
      percent: -33.3,
    });
  });

  it('marks a window before the platform existed as not comparable', () => {
    expect(compare('newTenants', 5, 0, false)).toMatchObject({
      state: 'no-baseline',
      percent: null,
    });
  });

  it('carries the metric direction so the UI can colour a rise in failures red', () => {
    expect(compare('failedPayments', 5, 1).direction).toBe('lower-is-better');
    expect(compare('collectedRevenue', 5, 1).direction).toBe(
      'higher-is-better',
    );
    expect(compare('netVolume', 5, 1).direction).toBe('higher-is-better');
  });

  it('rounds money deltas to the cent without float drift', () => {
    expect(compare('collectedRevenue', 0.3, 0.1).delta).toBe(0.2);
  });
});
