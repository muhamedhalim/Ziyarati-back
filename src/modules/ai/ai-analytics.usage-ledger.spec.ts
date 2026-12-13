import { AiAnalyticsService } from './ai-analytics.service';
import { LEDGER_CATEGORY_SQL, LEDGER_TOKENS_SQL } from './cost/ai-usage-ledger';

/**
 * The clinic's AI usage figures come from the usage ledger's CLINIC-paid rows:
 * the same rows and token formula the plan meter is settled to. They never come
 * from the monthly roll-ups, which held the platform-paid booking assistant.
 */
describe('AiAnalyticsService — clinic usage from the ledger', () => {
  const TENANT = 'clinic-x';

  function build(meter?: {
    used: number;
    limit: number | null;
    remaining: number | null;
  }) {
    const query = jest.fn(async (sql: string) => {
      if (/GROUP BY 1 ORDER BY 2 DESC/.test(sql))
        return [{ category: 'WHATSAPP', tokens: '700', requests: '5' }];
      if (/to_char/.test(sql))
        return [{ period: '2026-12', tokens: '700', requests: '5' }];
      if (/agentId/.test(sql)) return [];
      if (
        /created_at >= \$2/.test(sql) &&
        /SUM/.test(sql) &&
        !/FILTER/.test(sql)
      )
        return [{ tokens: '700' }];
      return [
        {
          tokens: '700',
          input: '600',
          cached: '200',
          output: '60',
          embedding: '40',
          requests: '5',
          estimated_rows: '0',
        },
      ];
    });
    const usageService = meter
      ? {
          getBreakdown: jest
            .fn()
            .mockResolvedValue({ metrics: { aiTokens: meter } }),
        }
      : undefined;
    const repo = {
      count: jest.fn().mockResolvedValue(0),
      createQueryBuilder: jest.fn(),
    };
    const service = new AiAnalyticsService(
      repo as never,
      repo as never,
      repo as never,
      repo as never,
      repo as never,
      { query } as never,
      usageService as never,
    );
    return { service, query, usageService };
  }

  it("reads only this clinic's CLINIC-paid ledger rows, never the roll-ups", async () => {
    const { service, query } = build();
    await service.usage(TENANT, {});
    expect(query).toHaveBeenCalled();
    for (const [sql, params] of query.mock.calls as unknown as Array<
      [string, unknown[]]
    >) {
      expect(sql).toContain('ai_cost_entries');
      expect(sql).toContain("cost_owner = 'CLINIC'");
      expect(sql).not.toMatch(/ai_usage_logs|ai_cost_logs/);
      expect(params[0]).toBe(TENANT);
    }
  });

  it('applies from/to to the exact row time, not to whole months', async () => {
    const { service, query } = build();
    await service.usage(TENANT, {
      from: '2026-12-05T00:00:00Z',
      to: '2026-12-06T00:00:00Z',
    });
    const [sql, params] = query.mock.calls[0] as unknown as [string, unknown[]];
    expect(sql).toContain('created_at >= $2');
    expect(sql).toContain('created_at < $3');
    expect(params[1]).toEqual(new Date('2026-12-05T00:00:00Z'));
    expect(params[2]).toEqual(new Date('2026-12-06T00:00:00Z'));
  });

  it('counts tokens as prompt + completion + embedding (cached reads are inside prompt, never added twice)', async () => {
    const { service, query } = build();
    const result = await service.usage(TENANT, {});
    expect(String(query.mock.calls[0][0])).toContain(LEDGER_TOKENS_SQL);
    expect(LEDGER_TOKENS_SQL).not.toContain('cached_input_tokens');
    expect(result.totalTokens).toBe(700);
    expect(result.cachedInputTokens).toBe(200);
    expect(result.byCategory).toEqual([
      { category: 'WHATSAPP', tokens: 700, requests: 5 },
    ]);
  });

  it('returns the plan meter for the current plan month next to the ledger figure', async () => {
    const { service } = build({ used: 700, limit: 100_000, remaining: 99_300 });
    const result = await service.usage(TENANT, {});
    expect(result.currentPeriod).toEqual(
      expect.objectContaining({
        ledgerTokens: 700,
        planUsed: 700,
        planLimit: 100_000,
        planRemaining: 99_300,
      }),
    );
  });

  it('categorises platform rows before any clinic category', () => {
    const platformIdx = LEDGER_CATEGORY_SQL.indexOf(
      "cost_owner = 'PLATFORM' THEN 'BOOKING_CHATBOT'",
    );
    const whatsappIdx = LEDGER_CATEGORY_SQL.indexOf("'WHATSAPP'");
    expect(platformIdx).toBeGreaterThan(-1);
    expect(platformIdx).toBeLessThan(whatsappIdx);
  });
});
