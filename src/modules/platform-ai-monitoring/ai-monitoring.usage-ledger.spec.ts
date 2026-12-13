import { ConfigService } from '@nestjs/config';

import { AiMonitoringService } from './ai-monitoring.service';
import { monthlyUsagePerClinic } from '../subscription-billing/usage-rollup';
import { USAGE_METRICS } from '../platform-usage/usage-metrics.registry';

/**
 * The platform AI screens read the usage ledger with an explicit owner split.
 * Clinic rankings never include the platform-paid booking assistant, and the
 * reconciliation report cuts the ledger by UTC day and model, the way the
 * provider dashboard does.
 */
describe('AiMonitoringService — usage ledger', () => {
  function build(rows: Record<string, unknown[]> = {}) {
    const query = jest.fn(async (sql: string) => {
      for (const [needle, result] of Object.entries(rows))
        if (sql.includes(needle)) return result;
      return [];
    });
    const service = new AiMonitoringService(
      { query } as never,
      {
        queueCounts: jest.fn().mockResolvedValue({}),
        queue: () => ({ getJobs: async () => [] }),
      } as never,
      new ConfigService({}),
      { getTyped: jest.fn() } as never,
    );
    return { service, query };
  }

  it('overview: tokens/cost from the ledger, split by owner; clinic rankings are CLINIC-only', async () => {
    const { service, query } = build({
      'SELECT cost_owner,': [
        {
          cost_owner: 'CLINIC',
          category: 'WHATSAPP',
          tokens: '900',
          tokens_period: '100',
          requests: '3',
          cost_micro: '2000',
          cost_micro_period: '1000',
        },
        {
          cost_owner: 'PLATFORM',
          category: 'BOOKING_CHATBOT',
          tokens: '400',
          tokens_period: '40',
          requests: '2',
          cost_micro: '500',
          cost_micro_period: '50',
        },
      ],
    });
    const out = await service.overview();

    const sqls = (query.mock.calls as unknown as Array<[string]>).map(
      (c) => c[0],
    );
    expect(
      sqls.some((s) => /FROM ai_usage_logs|FROM ai_cost_logs/.test(s)),
    ).toBe(false);
    const rankings = sqls.filter((s) =>
      /JOIN tenants t ON t.id = e.tenant_id AND t.deleted_at IS NULL/.test(s),
    );
    expect(rankings.length).toBeGreaterThanOrEqual(2);
    for (const s of rankings) expect(s).toContain("cost_owner = 'CLINIC'");
    expect(sqls.some((s) => s.includes("e.cost_owner = 'PLATFORM'"))).toBe(
      true,
    );

    expect(out.attribution.clinic.tokens).toBe(900);
    expect(out.attribution.platform.tokens).toBe(400);
    expect(out.attribution.platform.costUsd).toBeCloseTo(0.0005);
  });

  it('reconciliation: UTC window, per model and day, estimated and uncertain rows apart, meter drift per clinic', async () => {
    const { service, query } = build({
      'GROUP BY provider, model, request_kind, cost_owner': [
        {
          provider: 'openai',
          model: 'gpt-5.6-luna',
          request_kind: 'CHAT',
          cost_owner: 'CLINIC',
          provider_reported_rows: 4,
          input_tokens: '1000',
          cached_input_tokens: '300',
          output_tokens: '200',
          embedding_tokens: '0',
          estimated_tokens: '0',
          estimated_rows: 0,
          retry_uncertain_rows: 1,
          unknown_outcome_rows: 0,
          cost_microusd: '1500',
        },
      ],
      'FULL OUTER JOIN': [
        {
          id: 'clinic-x',
          name: 'Clinic X',
          meter_tokens: '1700',
          ledger_tokens: '1200',
        },
      ],
    });
    const out = await service.reconciliation(
      '2026-12-01T00:00:00Z',
      '2026-12-02T00:00:00Z',
    );

    expect(out.window).toEqual({
      from: '2026-12-01T00:00:00.000Z',
      to: '2026-12-02T00:00:00.000Z',
      timezone: 'UTC',
    });
    expect(out.byModel[0]).toEqual(
      expect.objectContaining({
        inputTokens: 1000,
        cachedInputTokens: 300,
        retryUncertainRows: 1,
      }),
    );
    expect(out.quotaDrift.clinics).toEqual([
      {
        tenantId: 'clinic-x',
        tenantName: 'Clinic X',
        meterTokens: 1700,
        ledgerTokens: 1200,
        difference: 500,
      },
    ]);
    const daySql = (
      query.mock.calls as unknown as Array<[string, unknown[]]>
    ).find((c) => c[0].includes("AT TIME ZONE 'UTC'"));
    expect(daySql?.[1]).toEqual([
      new Date('2026-12-01T00:00:00Z'),
      new Date('2026-12-02T00:00:00Z'),
    ]);
    const drift = (
      query.mock.calls as unknown as Array<[string, unknown[]]>
    ).find((c) => c[0].includes('FULL OUTER JOIN'));
    expect(drift?.[1]).toContain('__guest_discovery__');
  });
});

describe('Platform usage roll-ups exclude the platform-paid booking assistant', () => {
  it('the per-clinic meter roll-up skips the guest-discovery system tenant', () => {
    expect(monthlyUsagePerClinic('$1')).toContain(
      '"slug" = \'__guest_discovery__\'',
    );
    expect(monthlyUsagePerClinic('$1')).toContain('NOT IN');
  });

  it('AI token and request drill-downs read CLINIC-paid ledger rows', () => {
    for (const key of ['aiTokens', 'aiRequests']) {
      const source = USAGE_METRICS[key].source!;
      expect(source.table).toBe('ai_cost_entries');
      expect(source.tenantColumn).toBe('tenant_id');
      expect(source.timeColumn).toBe('created_at');
      expect(source.where).toContain("cost_owner = 'CLINIC'");
    }
  });
});
