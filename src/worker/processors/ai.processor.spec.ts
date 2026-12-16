import { UnrecoverableError } from 'bullmq';

import { JOB } from '../../queue/queue.constants';
import { AiProcessor } from './ai.processor';

function buildProcessor(overrides: { retention?: jest.Mock } = {}) {
  const retention = {
    purgeExpiredAttempts:
      overrides.retention ??
      jest
        .fn()
        .mockResolvedValue({ deleted: 0, cutoff: '2026-01-01T00:00:00.000Z' }),
  };
  const processor = new AiProcessor(
    { cleanupExpired: jest.fn() } as any,
    { sweep: jest.fn() } as any,
    { reconcileProcessing: jest.fn() } as any,
    retention as any,
  );
  return { processor, retention };
}

// AI-008 (FR-029c, T079): the retention job name routes to
// AiToolCallRetentionService.
describe('AiProcessor — AI_TOOL_CALL_RETENTION routing (AI-008)', () => {
  it('routes the retention job to AiToolCallRetentionService.purgeExpiredAttempts and returns its result', async () => {
    const purge = jest
      .fn()
      .mockResolvedValue({ deleted: 42, cutoff: '2026-05-19T00:00:00.000Z' });
    const { processor, retention } = buildProcessor({ retention: purge });

    const result = await processor.process({
      name: JOB.AI_TOOL_CALL_RETENTION,
      attemptsMade: 0,
      data: { tenantId: null },
    } as any);

    expect(retention.purgeExpiredAttempts).toHaveBeenCalledTimes(1);
    expect(result).toEqual({ deleted: 42, cutoff: '2026-05-19T00:00:00.000Z' });
  });
});

/**
 * Owner decision D2: the `ai.execute` job (a second way into the AI engine,
 * architecture audit X-01) was removed. This queue runs maintenance sweeps
 * only, so a job it does not know — including a stale `ai.execute` left in
 * Redis — fails permanently instead of being run as a conversation turn.
 */
describe('AiProcessor — no conversation turns (D2)', () => {
  it.each(['ai.execute', 'some.unregistered.job'])(
    'rejects %s as an unknown job, without retrying',
    async (name) => {
      const { processor } = buildProcessor();
      await expect(
        processor.process({
          name,
          attemptsMade: 0,
          data: {
            tenantId: 'tenant-1',
            aiConversationId: 'conversation-1',
            content: 'hello',
            idempotencyKey: 'k',
          },
        } as any),
      ).rejects.toBeInstanceOf(UnrecoverableError);
    },
  );

  it('the job constant itself is gone', () => {
    expect(Object.values(JOB)).not.toContain('ai.execute');
  });
});
