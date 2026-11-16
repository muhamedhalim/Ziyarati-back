import {
  ALL_QUEUES,
  DISPATCH_ONLY_QUEUES,
  QUEUE,
} from './queue.constants';
import {
  DEFAULT_OVERSUBSCRIPTION_WARN_RATIO,
  estimateWorkerPoolBudget,
} from './worker-pool-budget';

/**
 * GAP-15 (gap audit 2026-11-16) — the worker runs far more jobs at once than it
 * has database connections. These tests pin the arithmetic that start-up logs.
 */
describe('estimateWorkerPoolBudget', () => {
  const nonDispatch = ALL_QUEUES.length - DISPATCH_ONLY_QUEUES.length;

  it('sums one shared concurrency per queue plus the dispatch queue for role "all"', () => {
    const b = estimateWorkerPoolBudget({
      role: 'all',
      poolMax: 10,
      workerConcurrency: 5,
      dispatchConcurrency: 25,
    });
    // storage-purge is capped at 4, so it contributes 4 rather than 5.
    const expected = (nonDispatch - 1) * 5 + 4 + 25;
    expect(b.queues).toBe(ALL_QUEUES.length);
    expect(b.maxConcurrentJobs).toBe(expected);
    expect(b.oversubscriptionRatio).toBe(Math.round((expected / 10) * 10) / 10);
  });

  it('matches the production shape the audit measured: far above the pool, and says so', () => {
    const b = estimateWorkerPoolBudget({ role: 'all', poolMax: 10 });
    expect(b.maxConcurrentJobs).toBeGreaterThan(100);
    expect(b.oversubscriptionRatio).toBeGreaterThanOrEqual(
      DEFAULT_OVERSUBSCRIPTION_WARN_RATIO,
    );
    expect(b.warning).toContain('10');
    expect(b.warning).toContain('WORKER_ROLE');
  });

  it('role "dispatch" counts only the campaign recipient queue', () => {
    const b = estimateWorkerPoolBudget({
      role: 'dispatch',
      poolMax: 10,
      workerConcurrency: 5,
      dispatchConcurrency: 25,
    });
    expect(b.queues).toBe(1);
    expect(b.maxConcurrentJobs).toBe(25);
    expect(b.oversubscriptionRatio).toBe(2.5);
    expect(b.warning).toBeUndefined();
  });

  it('role "critical" leaves the dispatch queue out', () => {
    const b = estimateWorkerPoolBudget({
      role: 'critical',
      poolMax: 10,
      workerConcurrency: 5,
      dispatchConcurrency: 25,
    });
    expect(b.queues).toBe(nonDispatch);
    expect(b.maxConcurrentJobs).toBe((nonDispatch - 1) * 5 + 4);
  });

  it('applies the storage-purge cap only when the shared concurrency is above it', () => {
    const low = estimateWorkerPoolBudget({
      role: 'critical',
      poolMax: 1,
      workerConcurrency: 2,
      dispatchConcurrency: 25,
    });
    expect(low.maxConcurrentJobs).toBe(nonDispatch * 2);
    expect(QUEUE.STORAGE_PURGE).toBeDefined();
  });

  it('gives no warning when the pool covers the work', () => {
    const b = estimateWorkerPoolBudget({
      role: 'critical',
      poolMax: 200,
      workerConcurrency: 5,
      dispatchConcurrency: 25,
    });
    expect(b.warning).toBeUndefined();
  });

  it('honours an explicit warning threshold', () => {
    const b = estimateWorkerPoolBudget({
      role: 'dispatch',
      poolMax: 10,
      workerConcurrency: 5,
      dispatchConcurrency: 25,
      warnRatio: 2,
    });
    expect(b.warning).toContain('2.5x');
  });

  it('never divides by zero for a nonsense pool size', () => {
    const b = estimateWorkerPoolBudget({
      role: 'dispatch',
      poolMax: 0,
      workerConcurrency: 5,
      dispatchConcurrency: 25,
    });
    expect(b.poolMax).toBe(1);
    expect(Number.isFinite(b.oversubscriptionRatio)).toBe(true);
  });
});
