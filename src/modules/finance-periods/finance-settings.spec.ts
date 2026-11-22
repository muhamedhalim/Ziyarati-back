import type { EntityManager } from 'typeorm';

import { isTrackedAt, readFinanceSettings } from './finance-settings';

const row = {
  tenantId: 't1',
  treasury_tracking_started_at: null,
  compensation_tracking_started_at: null,
  receptionist_expense_limit: '300.00',
  default_bank_account_id: null,
  updated_at: new Date('2026-11-18T00:00:00Z'),
};

describe('readFinanceSettings', () => {
  it('returns the row in one statement when it exists', async () => {
    const query = jest.fn().mockResolvedValueOnce([row]);
    const s = await readFinanceSettings(
      { query } as unknown as EntityManager,
      't1',
    );
    expect(query).toHaveBeenCalledTimes(1);
    expect(s.receptionistExpenseLimit).toBe(300);
    expect(s.treasuryTrackingStartedAt).toBeNull();
  });

  it('creates the missing row idempotently, then re-reads it', async () => {
    const query = jest
      .fn()
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([row]);
    const s = await readFinanceSettings(
      { query } as unknown as EntityManager,
      't1',
    );
    expect(query).toHaveBeenCalledTimes(3);
    expect(String(query.mock.calls[1][0])).toMatch(
      /ON CONFLICT \("tenantId"\) DO NOTHING/,
    );
    // Treasury (slice 3) and compensation (slice 6) are released: a new tenant tracks both from its creation.
    expect(query.mock.calls[1][1]).toEqual(['t1', true, true]);
    expect(s.tenantId).toBe('t1');
  });

  it('throws when the tenant does not exist (no invented settings)', async () => {
    const query = jest.fn().mockResolvedValue([]);
    await expect(
      readFinanceSettings({ query } as unknown as EntityManager, 'ghost'),
    ).rejects.toThrow(/tenant ghost not found/);
  });
});

describe('isTrackedAt', () => {
  const start = new Date('2026-11-18T00:00:00Z');
  it('is false while the capability is not released', () => {
    expect(isTrackedAt(null, new Date())).toBe(false);
  });
  it('is false before the start and true on or after it', () => {
    expect(isTrackedAt(start, new Date('2026-11-17T23:59:59Z'))).toBe(false);
    expect(isTrackedAt(start, start)).toBe(true);
    expect(isTrackedAt(start, new Date('2026-12-01T00:00:00Z'))).toBe(true);
  });
});
