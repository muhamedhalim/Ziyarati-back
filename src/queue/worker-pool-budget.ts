import {
  DISPATCH_ONLY_QUEUES,
  QUEUE,
  QueueName,
  WorkerRole,
  dispatchConcurrency,
  queuesForRole,
  workerConcurrency,
} from './queue.constants';

/**
 * GAP-15 (gap audit 2026-11-16) — how far the worker's job concurrency exceeds
 * its database connection pool.
 *
 * Every queue gets its own BullMQ `Worker`, and each one runs up to
 * `workerConcurrency()` jobs at once (the campaign recipient queue runs
 * `dispatchConcurrency()`, storage purge is capped at 4). Summed over the queues
 * one process serves, that is far more than `WORKER_DB_POOL_MAX`. This is an
 * UPPER BOUND on simultaneous database demand, not a prediction: most jobs spend
 * their time waiting on a provider (WhatsApp, OpenAI, SES), not holding a
 * connection. It is still the number that decides how bad a burst can get, so it
 * is logged at start-up and compared with the pool a task actually has.
 *
 * Pure and dependency-free so the arithmetic can be tested without Nest, Redis
 * or Postgres. It changes no concurrency and no pool size.
 */
export interface WorkerPoolBudget {
  /** Queues this process registers a consumer for. */
  queues: number;
  /** Most jobs this process can be running at the same moment. */
  maxConcurrentJobs: number;
  poolMax: number;
  /** `maxConcurrentJobs / poolMax`. 1 means every job could hold a connection. */
  oversubscriptionRatio: number;
  /** Present when the ratio is at or above the warning threshold. */
  warning: string | undefined;
}

/** Concurrency ceiling a queue's own processor applies on top of the shared setting. */
const QUEUE_CONCURRENCY_CAPS: Partial<Record<QueueName, number>> = {
  [QUEUE.STORAGE_PURGE]: 4,
};

/**
 * The ratio from which the start-up line carries a warning. The load work in
 * `docs/CACHING_QUEUES_AUDIT.md` found acquisition wait grows with this ratio and
 * stops improving past roughly 1.5–2× when the pool itself is enlarged, so 10×
 * is well into "a burst will queue on the pool and time out" territory.
 */
export const DEFAULT_OVERSUBSCRIPTION_WARN_RATIO = 10;

export interface WorkerPoolBudgetInput {
  role: WorkerRole;
  poolMax: number;
  /** Defaults to `workerConcurrency()`. */
  workerConcurrency?: number;
  /** Defaults to `dispatchConcurrency()`. */
  dispatchConcurrency?: number;
  warnRatio?: number;
}

export function estimateWorkerPoolBudget(
  input: WorkerPoolBudgetInput,
): WorkerPoolBudget {
  const shared = input.workerConcurrency ?? workerConcurrency();
  const dispatch = input.dispatchConcurrency ?? dispatchConcurrency();
  const warnRatio = input.warnRatio ?? DEFAULT_OVERSUBSCRIPTION_WARN_RATIO;

  const queues = queuesForRole(input.role);
  let maxConcurrentJobs = 0;
  for (const queue of queues) {
    if (DISPATCH_ONLY_QUEUES.includes(queue)) {
      maxConcurrentJobs += dispatch;
      continue;
    }
    const cap = QUEUE_CONCURRENCY_CAPS[queue];
    maxConcurrentJobs += cap === undefined ? shared : Math.min(shared, cap);
  }

  const poolMax = Math.max(1, Math.floor(input.poolMax));
  const oversubscriptionRatio =
    Math.round((maxConcurrentJobs / poolMax) * 10) / 10;

  const warning =
    oversubscriptionRatio >= warnRatio
      ? `Worker role "${input.role}" can run ${maxConcurrentJobs} jobs at once across ` +
        `${queues.length} queues against a database pool of ${poolMax} ` +
        `(${oversubscriptionRatio}x). A burst across several queues will queue on the pool and ` +
        `can time out waiting for a connection. Lower WORKER_CONCURRENCY, split the dispatch ` +
        `queue with WORKER_ROLE, or add connection pooling (see the capacity runbook).`
      : undefined;

  return {
    queues: queues.length,
    maxConcurrentJobs,
    poolMax,
    oversubscriptionRatio,
    warning,
  };
}
