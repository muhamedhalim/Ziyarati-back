import type { EntityManager } from 'typeorm';

import { readClosedSnapshot } from './closed-snapshot';

describe('readClosedSnapshot', () => {
  it('returns the stored snapshot of a CLOSED month', async () => {
    const query = jest.fn().mockResolvedValue([
      {
        period: '2026-10',
        snapshot: { netSales: 100 },
        version: 2,
        closed_at: new Date('2026-11-02T00:00:00Z'),
      },
    ]);
    const s = await readClosedSnapshot(
      { query } as unknown as EntityManager,
      't1',
      '2026-10',
    );
    expect(s).toEqual({
      period: '2026-10',
      snapshot: { netSales: 100 },
      version: 2,
      closedAt: new Date('2026-11-02T00:00:00Z'),
    });
    expect(String(query.mock.calls[0][0])).toMatch(/"status" = 'CLOSED'/);
    expect(query.mock.calls[0][1]).toEqual(['t1', '2026-10']);
  });

  it('returns null for an open, reopened or unknown month', async () => {
    const query = jest.fn().mockResolvedValue([]);
    await expect(
      readClosedSnapshot(
        { query } as unknown as EntityManager,
        't1',
        '2026-11',
      ),
    ).resolves.toBeNull();
  });
});
