import {
  SERVICE_PROMOTION_EVENT,
  ServicePromotionEndedEvent,
  ServicePromotionSweepService,
} from './service-promotion-sweep.service';

describe('ServicePromotionSweepService — idempotent boundary claims (side effects only)', () => {
  const now = new Date('2026-11-12T21:00:30.000Z');

  function build(results: unknown[]) {
    const query = jest.fn();
    for (const r of results) query.mockResolvedValueOnce(r);
    const emit = jest.fn();
    const svc = new ServicePromotionSweepService(
      { query } as never,
      { emit } as never,
    );
    return { svc, query, emit };
  }

  it('claims ended promotions once and emits one event per claim', async () => {
    const rows = [
      {
        id: 's1',
        tenantId: 't1',
        promo_price: '400.00',
        promo_ends_at: new Date('2026-11-12T21:00:00Z'),
      },
      {
        id: 's2',
        tenantId: 't2',
        promo_price: '90.50',
        promo_ends_at: new Date('2026-11-12T20:00:00Z'),
      },
    ];
    // pg UPDATE … RETURNING through TypeORM yields [rows, affected]
    const { svc, query, emit } = build([[rows, 2]]);
    await expect(svc.sweep(now)).resolves.toEqual({ claimed: 2 });

    const [sql, params] = query.mock.calls[0];
    expect(sql).toContain('"promo_ended_processed_at" IS NULL');
    expect(sql).toContain('"promo_ends_at" <= $1');
    expect(sql).toContain('SKIP LOCKED');
    expect(sql).not.toMatch(/base_price\s*=/); // never rewrites the original price
    expect(sql).not.toMatch(/promo_price\s*=/); // nor the offer record
    expect(params).toEqual([now]);

    expect(emit).toHaveBeenCalledTimes(2);
    expect(emit).toHaveBeenCalledWith(
      SERVICE_PROMOTION_EVENT.ENDED,
      new ServicePromotionEndedEvent(
        't1',
        's1',
        400,
        new Date('2026-11-12T21:00:00Z'),
      ),
    );
  });

  it('a duplicate / delayed re-run claims nothing and emits nothing', async () => {
    const { svc, emit } = build([[[], 0]]);
    await expect(svc.sweep(now)).resolves.toEqual({ claimed: 0 });
    expect(emit).not.toHaveBeenCalled();
  });

  it('also accepts a bare row array from the driver', async () => {
    const { svc } = build([
      [{ id: 's1', tenantId: 't1', promo_price: '1.00', promo_ends_at: now }],
    ]);
    await expect(svc.sweep(now)).resolves.toEqual({ claimed: 1 });
  });
});
