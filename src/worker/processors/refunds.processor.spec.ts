import { RefundsProcessor } from './refunds.processor';
import { RefundRecoveryService } from '../../modules/payments/refund-recovery.service';
import { FinancialMetricsService } from '../../modules/payments/financial-metrics.service';
import { DistributedLockService } from '../../queue/distributed-lock.service';

describe('RefundsProcessor', () => {
  it('reaps stale pending refunds and records a heartbeat', async () => {
    const recovery = {
      reapStalePending: jest.fn().mockResolvedValue({ finalized: 2 }),
    };
    const metrics = {
      recordReaperHeartbeat: jest.fn().mockResolvedValue(undefined),
    };
    const lock = {
      acquire: jest.fn().mockResolvedValue('tok'),
      release: jest.fn().mockResolvedValue(undefined),
    };
    const processor = new RefundsProcessor(
      recovery as unknown as RefundRecoveryService,
      metrics as unknown as FinancialMetricsService,
      lock as unknown as DistributedLockService,
    );

    const result = await processor.process({} as any);
    expect(result).toEqual({ finalized: 2 });
    expect(metrics.recordReaperHeartbeat).toHaveBeenCalledWith({
      finalized: 2,
    });
    expect(lock.release).toHaveBeenCalledWith('lock:refunds-reap', 'tok');
  });

  it('[IDM-18] skips (no gateway lookups, no heartbeat) when another run holds the lock', async () => {
    const recovery = { reapStalePending: jest.fn() };
    const metrics = { recordReaperHeartbeat: jest.fn() };
    const lock = {
      acquire: jest.fn().mockResolvedValue(null),
      release: jest.fn(),
    };
    const processor = new RefundsProcessor(
      recovery as unknown as RefundRecoveryService,
      metrics as unknown as FinancialMetricsService,
      lock as unknown as DistributedLockService,
    );
    await expect(processor.process({} as any)).resolves.toEqual({
      skipped: true,
    });
    expect(recovery.reapStalePending).not.toHaveBeenCalled();
    expect(metrics.recordReaperHeartbeat).not.toHaveBeenCalled();
  });
});
