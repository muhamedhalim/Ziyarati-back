import { parseSalesPeriod } from './sales-period.util';
import { SalesProgressService } from './sales-progress.service';

/**
 * Regression: with `includeUntargeted`, the months were derived from the UTC
 * components of each period's start. A Saudi month starts at 21:00Z on the day
 * BEFORE, so asking for May produced April's rows and May came back empty.
 */
function build() {
  const dataSource = { query: jest.fn().mockResolvedValue([]) } as any;
  const settings = { getTyped: jest.fn().mockResolvedValue('SAR') } as any;
  return new SalesProgressService(dataSource, settings);
}

const monthsReturned = async (from: string, to: string) => {
  const rows = await build().rows({
    employeeIds: ['e1'],
    from: parseSalesPeriod(from),
    to: parseSalesPeriod(to),
    includeUntargeted: true,
    metrics: new Set(['new_clinics'] as const),
    targets: [],
  });
  return rows.map((r) => r.period);
};

describe('SalesProgressService.rows (includeUntargeted)', () => {
  it('returns rows for the requested month, not the one before it', async () => {
    await expect(monthsReturned('2019-05', '2019-05')).resolves.toEqual([
      '2019-05',
    ]);
  });

  it('covers every month of a range that crosses a year boundary', async () => {
    await expect(monthsReturned('2026-12', '2027-02')).resolves.toEqual([
      '2026-12',
      '2027-01',
      '2027-02',
    ]);
  });
});
