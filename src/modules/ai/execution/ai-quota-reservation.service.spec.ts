import { AiQuotaReservationService } from './ai-quota-reservation.service';

/**
 * Unit level (mocked database). The row locks, SKIP LOCKED, attempt windows and
 * real concurrency are proven against Postgres in `ai-quota-reservation.pg.spec.ts`.
 */
function build(lockedRow: Record<string, unknown> | undefined = undefined) {
  const managerQuery = jest.fn(async (sql: string, _params?: unknown[]) => {
    if (sql.includes('FOR UPDATE') && sql.includes('WHERE id = $1')) {
      return lockedRow ? [lockedRow] : [];
    }
    return [];
  });
  const manager = { query: managerQuery };
  const dataSource = {
    query: jest.fn().mockResolvedValue([]),
    transaction: jest.fn(async (cb: (m: unknown) => Promise<unknown>) =>
      cb(manager),
    ),
  };
  const usage = {
    incrementIfWithinLimit: jest.fn(),
    adjustReserved: jest.fn().mockResolvedValue(undefined),
  };
  const svc = new AiQuotaReservationService(
    dataSource as never,
    usage as never,
  );
  return { svc, usage, managerQuery, dataSource, manager };
}

describe('AiQuotaReservationService', () => {
  it('admits on the estimate and records the reservation on the same transaction', async () => {
    const h = build();
    h.usage.incrementIfWithinLimit.mockResolvedValue({
      applied: true,
      used: 0,
      limit: 10_000,
      fundedBy: 'plan',
    });
    const out = await h.svc.reserve({
      tenantId: 't1',
      operationKey: 'k1',
      kind: 'CHAT',
      amounts: [1500, 1],
    });
    expect(out).toEqual(
      expect.objectContaining({
        applied: true,
        units: 1500,
        reservationId: expect.any(String),
      }),
    );
    expect(h.usage.incrementIfWithinLimit).toHaveBeenCalledWith(
      't1',
      'AI_TOKENS',
      1500,
      h.manager,
    );
    const insert = h.managerQuery.mock.calls.find((c) =>
      String(c[0]).includes('INSERT INTO ai_quota_reservations'),
    );
    expect(insert?.[1]).toEqual([
      out.reservationId,
      't1',
      't1',
      'k1',
      'CHAT',
      expect.any(String),
      'plan',
      1500,
    ]);
  });

  it('falls back to the 1-unit admission in the tail of the allowance', async () => {
    const h = build();
    h.usage.incrementIfWithinLimit
      .mockResolvedValueOnce({
        applied: false,
        used: 9_900,
        limit: 10_000,
        fundedBy: 'none',
      })
      .mockResolvedValueOnce({
        applied: true,
        used: 0,
        limit: 10_000,
        fundedBy: 'plan',
      });
    const out = await h.svc.reserve({
      tenantId: 't1',
      operationKey: 'k1',
      kind: 'CHAT',
      amounts: [1500, 1],
    });
    expect(out.units).toBe(1);
  });

  it('a refused admission records nothing and reports the meter', async () => {
    const h = build();
    h.usage.incrementIfWithinLimit.mockResolvedValue({
      applied: false,
      used: 10_000,
      limit: 10_000,
      fundedBy: 'none',
    });
    const out = await h.svc.reserve({
      tenantId: 't1',
      operationKey: 'k1',
      kind: 'CHAT',
      amounts: [1500, 1],
    });
    expect(out).toEqual({
      applied: false,
      used: 10_000,
      limit: 10_000,
      fundedBy: 'none',
      units: 0,
      reservationId: null,
    });
    expect(h.managerQuery).not.toHaveBeenCalled();
  });

  it('settles from what the reservation holds, in its own plan month, with its funding', async () => {
    const h = build({
      id: 'r1',
      tenant_id: 't1',
      period_month: '2026-11',
      funded_by: 'credit',
      charged_units: '1500',
      status: 'RESERVED',
    });
    const legacy = jest.fn();
    expect(
      await h.svc.settle({ reservationId: 'r1', actualTokens: 400, legacy }),
    ).toBe('settled');
    expect(h.usage.adjustReserved).toHaveBeenCalledWith(
      't1',
      'AI_TOKENS',
      -1100,
      {
        fundedBy: 'credit',
        manager: h.manager,
        periodMonth: '2026-11',
      },
    );
    expect(legacy).not.toHaveBeenCalled();
  });

  it('a recovered reservation is settled again only by the difference (a slow turn finishing late)', async () => {
    const h = build({
      id: 'r1',
      tenant_id: 't1',
      period_month: '2026-12',
      funded_by: 'plan',
      charged_units: '350',
      status: 'RECOVERED',
    });
    await h.svc.settle({
      reservationId: 'r1',
      actualTokens: 500,
      legacy: jest.fn(),
    });
    expect(h.usage.adjustReserved).toHaveBeenCalledWith(
      't1',
      'AI_TOKENS',
      150,
      expect.anything(),
    );
  });

  it('an already settled reservation is never moved again (retries and duplicates)', async () => {
    const h = build({
      id: 'r1',
      tenant_id: 't1',
      period_month: '2026-12',
      funded_by: 'plan',
      charged_units: '400',
      status: 'SETTLED',
    });
    expect(
      await h.svc.settle({
        reservationId: 'r1',
        actualTokens: 9_999,
        legacy: jest.fn(),
      }),
    ).toBe('already-settled');
    expect(h.usage.adjustReserved).not.toHaveBeenCalled();
  });

  it('without a reservation row it settles exactly as before (in-memory legacy path)', async () => {
    const h = build(undefined);
    const legacy = jest.fn().mockResolvedValue(undefined);
    expect(
      await h.svc.settle({ reservationId: null, actualTokens: 1, legacy }),
    ).toBe('legacy');
    expect(
      await h.svc.settle({ reservationId: 'gone', actualTokens: 1, legacy }),
    ).toBe('legacy');
    expect(legacy).toHaveBeenCalledTimes(2);
    expect(h.usage.adjustReserved).not.toHaveBeenCalled();
  });

  it('a settlement that fails rolls back and leaves the reservation for the sweep', async () => {
    const h = build({
      id: 'r1',
      tenant_id: 't1',
      period_month: '2026-12',
      funded_by: 'plan',
      charged_units: '1500',
      status: 'RESERVED',
    });
    h.usage.adjustReserved.mockRejectedValue(new Error('db down'));
    await expect(
      h.svc.settle({
        reservationId: 'r1',
        actualTokens: 400,
        legacy: jest.fn(),
      }),
    ).rejects.toThrow('db down');
    expect(
      h.managerQuery.mock.calls.some((c) =>
        String(c[0]).includes("status = 'SETTLED'"),
      ),
    ).toBe(false);
  });
});
