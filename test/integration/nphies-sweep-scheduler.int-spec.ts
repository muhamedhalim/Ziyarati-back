/**
 * OFFLINE integration test - real Redis + real BullMQ, spec 020 F-P3-07 (the scheduler of `nphies.outcome-unknown.sweep`).
 * No Postgres, no NPHIES, no network beyond the disposable Redis. The sweep itself is a stub here: its behaviour
 * against Postgres is pinned by `nphies-sweep-scheduler.real-data.spec.ts`. What this file proves:
 *
 *   1. the REAL `ScheduleRegistrarService` registers exactly one repeatable for the sweep, and registering again
 *      (a worker restart) or from a second instance leaves exactly one;
 *   2. two worker instances consuming the real queue never run the sweep at the same time (cross-instance lock);
 *   3. a holder that crashed (lock left behind) delays the sweep only until the lock's TTL, then the next tick runs;
 *   4. a worker that is closed and replaced keeps the one schedule and the new worker runs the next tick.
 *
 * Needs a reachable Redis (REDIS_URL, default redis://127.0.0.1:6379). It FAILS rather than skipping when Redis is down.
 * Run: npx jest --config test/jest-integration.json nphies-sweep-scheduler
 */
import { randomUUID } from 'node:crypto';

import { Logger } from '@nestjs/common';
import { Job, Queue, Worker } from 'bullmq';
import IORedis from 'ioredis';

import { DistributedLockService } from '../../src/queue/distributed-lock.service';
import { JOB, QUEUE } from '../../src/queue/queue.constants';
import { ProducerQueues } from '../../src/queue/producer-queues';
import { QueueService } from '../../src/queue/queue.service';
import {
  NPHIES_SWEEP_LOCK_KEY,
  NphiesMaintenanceProcessor,
} from '../../src/worker/processors/nphies-maintenance.processor';
import { ScheduleRegistrarService } from '../../src/worker/schedule-registrar.service';

const REDIS_URL = process.env.REDIS_URL ?? 'redis://127.0.0.1:6379';
const PREFIX = `zt-nphies-sweep-${randomUUID().slice(0, 8)}`;
const env: Record<string, unknown> = {
  REDIS_URL,
  NODE_ENV: 'test',
  QUEUE_DEFAULT_ATTEMPTS: 1,
  QUEUE_BACKOFF_MS: 50,
};
const config = {
  get: jest.fn((k: string, d?: unknown) => (k in env ? env[k] : d)),
} as never;
const workerConn = () => {
  const u = new URL(REDIS_URL);
  return {
    host: u.hostname,
    port: Number(u.port || 6379),
    maxRetriesPerRequest: null as null,
  };
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const until = async (fn: () => boolean | Promise<boolean>, ms = 8000) => {
  const t0 = Date.now();
  while (!(await fn())) {
    if (Date.now() - t0 > ms) throw new Error('timeout');
    await sleep(25);
  }
};

describe('NPHIES outcome-unknown sweep scheduler (real Redis + BullMQ)', () => {
  let admin: Queue;
  let redis: IORedis;
  let lock: DistributedLockService;
  const closers: Array<() => Promise<unknown>> = [];

  const newQueueService = () => {
    const producers = new ProducerQueues(config);
    closers.push(async () => producers.onModuleDestroy?.());
    return new QueueService(
      producers,
      { getCorrelationId: () => 'cid-int', getUser: () => undefined } as never,
      {} as never,
      config,
    );
  };
  const registrar = (qs: QueueService) =>
    new ScheduleRegistrarService(qs, config);
  const repeatables = async () =>
    (await admin.getRepeatableJobs()).filter(
      (r) => r.name === JOB.NPHIES_OUTCOME_UNKNOWN_SWEEP,
    );

  /** One worker instance: the real processor over the real queue, with a stub sweep that records overlap. */
  const startInstance = (probe: {
    running: number;
    maxRunning: number;
    runs: number;
    holdMs: number;
    results: unknown[];
  }) => {
    const sweeper = {
      sweep: jest.fn(async () => {
        probe.running += 1;
        probe.maxRunning = Math.max(probe.maxRunning, probe.running);
        await sleep(probe.holdMs);
        probe.runs += 1;
        probe.running -= 1;
        return { enqueued: 0 };
      }),
    };
    const metrics = {
      recordNphiesSweepRun: jest.fn(),
      setWorkerHeartbeat: jest.fn(),
    };
    const proc = new NphiesMaintenanceProcessor(
      sweeper as never,
      { assertAuthorized: jest.fn(async () => undefined) } as never,
      lock,
      metrics as never,
      { scan: jest.fn() } as never,
    );
    const w = new Worker(
      QUEUE.NPHIES_MAINTENANCE,
      async (job: Job) => {
        const out = await proc.process(job);
        probe.results.push(out);
        return out;
      },
      { connection: workerConn(), prefix: PREFIX, concurrency: 1 },
    );
    closers.push(() => w.close());
    return { worker: w, sweeper, metrics };
  };
  const probe = (holdMs: number) => ({
    running: 0,
    maxRunning: 0,
    runs: 0,
    holdMs,
    results: [] as unknown[],
  });

  beforeAll(async () => {
    process.env.QUEUE_ENV_PREFIX = PREFIX;
    jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    redis = new IORedis(REDIS_URL, { maxRetriesPerRequest: 2 });
    await redis.ping();
    lock = new DistributedLockService({ application: redis } as never);
    admin = new Queue(QUEUE.NPHIES_MAINTENANCE, {
      connection: workerConn(),
      prefix: PREFIX,
    });
  });

  beforeEach(async () => {
    await admin.obliterate({ force: true });
    await redis.del(NPHIES_SWEEP_LOCK_KEY);
  });

  afterEach(async () => {
    while (closers.length) await closers.pop()!().catch(() => undefined);
  });

  afterAll(async () => {
    await admin.obliterate({ force: true });
    await admin.close();
    await redis.quit();
    delete process.env.QUEUE_ENV_PREFIX;
    jest.restoreAllMocks();
  });

  it('registers exactly one one-minute repeatable for the sweep, SYSTEM payload (no tenant)', async () => {
    await registrar(newQueueService()).onApplicationBootstrap();
    const found = await repeatables();
    expect(found).toHaveLength(1);
    expect(found[0].pattern).toBe('* * * * *');
    const delayed = await admin.getDelayed();
    const job = delayed.find(
      (j) => j.name === JOB.NPHIES_OUTCOME_UNKNOWN_SWEEP,
    );
    expect(job?.data).toMatchObject({ tenantId: null });
  });

  it('repeated worker start-up, and a second worker instance, leave exactly one schedule', async () => {
    const a = registrar(newQueueService());
    await a.onApplicationBootstrap();
    await a.onApplicationBootstrap(); // the same process registering again
    await registrar(newQueueService()).onApplicationBootstrap(); // a restart (new process)
    await Promise.all([
      registrar(newQueueService()).onApplicationBootstrap(), // two replicas starting together
      registrar(newQueueService()).onApplicationBootstrap(),
    ]);
    expect(await repeatables()).toHaveLength(1);
    const delayed = (await admin.getDelayed()).filter(
      (j) => j.name === JOB.NPHIES_OUTCOME_UNKNOWN_SWEEP,
    );
    expect(delayed).toHaveLength(1); // one pending tick, not one per registration
  });

  it('two worker instances never run the sweep at the same time', async () => {
    const p = probe(400);
    startInstance(p);
    startInstance(p);
    // a burst of ticks, as after a Redis outage or a clock catch-up
    for (let i = 0; i < 6; i++) {
      await admin.add(JOB.NPHIES_OUTCOME_UNKNOWN_SWEEP, { tenantId: null });
    }
    await until(() => p.results.length === 6);
    expect(p.maxRunning).toBe(1); // never two at once
    expect(p.runs).toBeGreaterThanOrEqual(1);
    const skipped = p.results.filter((r) => (r as any)?.skipped === true);
    const ran = p.results.filter((r) => (r as any)?.skipped !== true);
    expect(ran.length).toBe(p.runs);
    expect(skipped.length + ran.length).toBe(6);
    expect(await redis.get(NPHIES_SWEEP_LOCK_KEY)).toBeNull(); // released
  });

  it('a holder that crashed leaves the lock; the sweep resumes after its TTL, not before, and never overlaps', async () => {
    await redis.set(NPHIES_SWEEP_LOCK_KEY, 'dead-holder', 'PX', 700);
    const p = probe(10);
    startInstance(p);
    await admin.add(JOB.NPHIES_OUTCOME_UNKNOWN_SWEEP, { tenantId: null });
    await until(() => p.results.length === 1);
    expect(p.results[0]).toEqual({ skipped: true }); // the lock was still held: a no-op, not an error
    expect(p.runs).toBe(0);
    await sleep(800); // the dead holder's TTL passes
    await admin.add(JOB.NPHIES_OUTCOME_UNKNOWN_SWEEP, { tenantId: null });
    await until(() => p.results.length === 2);
    expect(p.runs).toBe(1);
    expect(p.maxRunning).toBe(1);
  });

  it('closing a worker and starting another keeps one schedule and the new worker runs the next tick', async () => {
    await registrar(newQueueService()).onApplicationBootstrap();
    const first = probe(10);
    const a = startInstance(first);
    await admin.add(JOB.NPHIES_OUTCOME_UNKNOWN_SWEEP, { tenantId: null });
    await until(() => first.runs === 1);
    await a.worker.close(); // the worker process stops

    await registrar(newQueueService()).onApplicationBootstrap(); // and its replacement starts
    expect(await repeatables()).toHaveLength(1);
    const second = probe(10);
    startInstance(second);
    await admin.add(JOB.NPHIES_OUTCOME_UNKNOWN_SWEEP, { tenantId: null });
    await until(() => second.runs === 1);
    expect(second.maxRunning).toBe(1);
  });
});
