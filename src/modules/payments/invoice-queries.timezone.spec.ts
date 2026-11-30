import { listInvoiceRows } from './invoice-queries';

/**
 * The Invoices tab's From/To are CALENDAR days chosen by the clinic. A bare
 * date or zone-less datetime is read on the clinic's calendar (Asia/Riyadh by
 * default): 2026-11-10 starts at 21:00Z on the 9th, not at UTC midnight. An
 * explicit `Z` / offset bound is an exact instant and passes through untouched.
 */
function run(query: Record<string, unknown>, timezone?: string) {
  const db = {
    query: jest
      .fn()
      .mockResolvedValueOnce([{ count: '0' }])
      .mockResolvedValueOnce([]),
  };
  return listInvoiceRows(
    db as never,
    'tenant-1',
    { page: 1, limit: 20, ...query } as never,
    { branchIds: null } as never,
    timezone,
  ).then(() => db.query.mock.calls[0][1] as unknown[]);
}

const dates = (params: unknown[]) =>
  params.filter((p): p is Date => p instanceof Date).map((d) => d.toISOString());

describe('invoice list date filters — clinic calendar', () => {
  it('a bare date from/to is Saudi midnight (21:00Z the day before)', async () => {
    const params = await run({ from: '2026-11-10', to: '2026-11-11' });
    expect(dates(params)).toEqual(['2026-11-09T21:00:00.000Z', '2026-11-10T21:00:00.000Z']);
  });

  it('defaults to Riyadh when no clinic zone is passed, and honours an explicit clinic zone', async () => {
    expect(dates(await run({ from: '2026-11-10' }))).toEqual(['2026-11-09T21:00:00.000Z']);
    expect(dates(await run({ from: '2026-11-10' }, 'Africa/Cairo'))).toEqual([
      '2026-11-09T22:00:00.000Z',
    ]);
  });

  it('an explicit Z / offset bound is an exact instant, not re-interpreted', async () => {
    const params = await run({
      from: '2026-11-09T21:00:00.000Z',
      to: '2026-11-10T10:00:00+03:00',
    });
    expect(dates(params)).toEqual(['2026-11-09T21:00:00.000Z', '2026-11-10T07:00:00.000Z']);
  });

  it('an invoice created 00:30 Riyadh on the 10th (21:30Z on the 9th) falls inside 10 Nov, not 9 Nov', async () => {
    const [from, to] = dates(await run({ from: '2026-11-10', to: '2026-11-11' }));
    const created = new Date('2026-11-09T21:30:00.000Z');
    expect(created >= new Date(from) && created < new Date(to)).toBe(true);
  });
});
