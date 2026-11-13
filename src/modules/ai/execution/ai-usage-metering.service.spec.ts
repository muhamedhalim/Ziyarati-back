/**
 * Characterization of the AI turn's write side (CQ-05, Phase 1 of the
 * 2026-11-07 clean-code audit). These pin today's quota-settlement and
 * usage-log behaviour BEFORE the send/stream pipeline is refactored (CQ-01),
 * so any change to what a turn charges is a visible test failure.
 */
import { AiUsageMeteringService } from './ai-usage-metering.service';
import { USAGE_METRIC } from '../../subscription-billing/usage-metric';
import { AI_MESSAGE_ROLE, currentPeriodMonth } from '../ai.constants';

describe('AiUsageMeteringService', () => {
  const TENANT = 'tenant-1';
  let usage: {
    increment: jest.Mock;
    settleCreditRemainder: jest.Mock;
    release: jest.Mock;
  };
  let manager: { query: jest.Mock; getRepository: jest.Mock };
  let repo: { create: jest.Mock; save: jest.Mock };
  let dataSource: { transaction: jest.Mock };
  let svc: AiUsageMeteringService;

  beforeEach(() => {
    usage = {
      increment: jest.fn().mockResolvedValue(undefined),
      settleCreditRemainder: jest.fn().mockResolvedValue(undefined),
      release: jest.fn().mockResolvedValue(undefined),
    };
    repo = {
      create: jest.fn((v: Record<string, unknown>) => ({ ...v })),
      save: jest.fn(async (v: Record<string, unknown>) => ({ id: 'msg-1', ...v })),
    };
    manager = {
      query: jest.fn(),
      getRepository: jest.fn(() => repo),
    };
    dataSource = {
      transaction: jest.fn((fn: (m: unknown) => unknown) => fn(manager)),
    };
    svc = new AiUsageMeteringService(dataSource as never, usage as never);
  });

  describe('settleTokens', () => {
    it('plan-funded: tops the 1-token admission up by totalTokens - 1 and settles no credit', async () => {
      await svc.settleTokens(TENANT, 120, 'plan');

      expect(usage.increment).toHaveBeenCalledTimes(1);
      expect(usage.increment).toHaveBeenCalledWith(TENANT, USAGE_METRIC.AI_TOKENS, 119);
      expect(usage.settleCreditRemainder).not.toHaveBeenCalled();
    });

    it('unfunded ("none"): same top-up, no credit settlement', async () => {
      await svc.settleTokens(TENANT, 10, 'none');

      expect(usage.increment).toHaveBeenCalledWith(TENANT, USAGE_METRIC.AI_TOKENS, 9);
      expect(usage.settleCreditRemainder).not.toHaveBeenCalled();
    });

    it('credit-funded: also settles the real remainder against the credit (FIN-011)', async () => {
      await svc.settleTokens(TENANT, 500, 'credit');

      expect(usage.increment).toHaveBeenCalledWith(TENANT, USAGE_METRIC.AI_TOKENS, 499);
      expect(usage.settleCreditRemainder).toHaveBeenCalledWith(
        TENANT,
        USAGE_METRIC.AI_TOKENS,
        499,
      );
    });

    it('credit settlement failure is swallowed (the turn already happened)', async () => {
      usage.settleCreditRemainder.mockRejectedValue(new Error('ledger down'));

      await expect(svc.settleTokens(TENANT, 50, 'credit')).resolves.toBeUndefined();
    });

    it('increment failure is NOT swallowed', async () => {
      usage.increment.mockRejectedValue(new Error('db down'));

      await expect(svc.settleTokens(TENANT, 50, 'plan')).rejects.toThrow('db down');
      expect(usage.settleCreditRemainder).not.toHaveBeenCalled();
    });

    it('a 1-token turn against the 1-token tail reservation changes nothing', async () => {
      await svc.settleTokens(TENANT, 1, 'plan');
      expect(usage.increment).not.toHaveBeenCalled();
      expect(usage.release).not.toHaveBeenCalled();
    });

    it('settles against the reserved estimate: tops up above it, hands back the surplus below it', async () => {
      await svc.settleTokens(TENANT, 2000, 'plan', 1500);
      expect(usage.increment).toHaveBeenCalledWith(TENANT, USAGE_METRIC.AI_TOKENS, 500);

      await svc.settleTokens(TENANT, 300, 'plan', 1500);
      expect(usage.release).toHaveBeenCalledWith(TENANT, USAGE_METRIC.AI_TOKENS, 1200, 'plan');
    });
  });

  describe('recordUsage', () => {
    const period = currentPeriodMonth();

    it('with an agent: one race-safe upsert on (tenant, agent, period)', async () => {
      manager.query.mockResolvedValue([]);

      await svc.recordUsage(manager as never, TENANT, 'agent-9', 42);

      expect(manager.query).toHaveBeenCalledTimes(1);
      const [sql, params] = manager.query.mock.calls[0] as [string, unknown[]];
      expect(sql).toContain('ON CONFLICT ("tenantId", "agentId", period_month)');
      expect(sql).toContain('total_tokens   = ai_usage_logs.total_tokens   + EXCLUDED.total_tokens');
      expect(params).toEqual([TENANT, 'agent-9', period, 42]);
    });

    it('without an agent: UPDATE that touched a row (TypeORM tuple) does not INSERT', async () => {
      manager.query.mockResolvedValueOnce([[{ id: 'row-1' }], 1]);

      await svc.recordUsage(manager as never, TENANT, null, 7);

      expect(manager.query).toHaveBeenCalledTimes(1);
      const [sql, params] = manager.query.mock.calls[0] as [string, unknown[]];
      expect(sql).toContain('"agentId" IS NULL');
      expect(params).toEqual([TENANT, period, 7]);
    });

    it('without an agent: UPDATE that touched nothing (empty tuple) INSERTs a NULL-agent row', async () => {
      manager.query.mockResolvedValueOnce([[], 0]).mockResolvedValueOnce([]);

      await svc.recordUsage(manager as never, TENANT, null, 7);

      expect(manager.query).toHaveBeenCalledTimes(2);
      const [sql, params] = manager.query.mock.calls[1] as [string, unknown[]];
      expect(sql).toContain('INSERT INTO ai_usage_logs');
      expect(sql).toContain('VALUES ($1, NULL, $2, $3, 1)');
      expect(params).toEqual([TENANT, period, 7]);
    });

    it('without an agent: a bare row array (non-tuple driver answer) is also read correctly', async () => {
      manager.query.mockResolvedValueOnce([{ id: 'row-1' }]);

      await svc.recordUsage(manager as never, TENANT, null, 3);

      expect(manager.query).toHaveBeenCalledTimes(1);
    });
  });

  describe('persistAssistantTurn', () => {
    it('saves the assistant row and meters the METER tenant in one transaction', async () => {
      manager.query.mockResolvedValue([]);

      const saved = await svc.persistAssistantTurn({
        tenantId: 'owner-tenant',
        meterTenantId: 'meter-tenant',
        aiConversationId: 'conv-1',
        agentId: 'agent-1',
        content: 'hello',
        completionTokens: 30,
        totalTokens: 130,
      });

      expect(dataSource.transaction).toHaveBeenCalledTimes(1);
      expect(repo.create).toHaveBeenCalledWith({
        ai_conversation_id: 'conv-1',
        tenant: { id: 'owner-tenant' },
        role: AI_MESSAGE_ROLE.ASSISTANT,
        content: 'hello',
        tokens_used: 30,
      });
      // Usage is recorded against the meter tenant with the TOTAL tokens.
      const [, params] = manager.query.mock.calls[0] as [string, unknown[]];
      expect(params).toEqual(['meter-tenant', 'agent-1', currentPeriodMonth(), 130]);
      expect(saved).toEqual(expect.objectContaining({ id: 'msg-1', content: 'hello' }));
    });

    it('a usage-log failure fails the whole transaction (row and usage stay together)', async () => {
      manager.query.mockRejectedValue(new Error('usage write failed'));

      await expect(
        svc.persistAssistantTurn({
          tenantId: 't',
          meterTenantId: 't',
          aiConversationId: 'c',
          agentId: null,
          content: 'x',
          completionTokens: 1,
          totalTokens: 2,
        }),
      ).rejects.toThrow('usage write failed');
    });
  });
});
