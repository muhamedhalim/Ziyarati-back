import { ConfigService } from '@nestjs/config';
import { Logger } from '@nestjs/common';

import { QueueMonitorService } from './queue-monitor.service';
import { QueueService } from '../queue/queue.service';
<<<<<<< HEAD
import { ALL_QUEUES, QUEUE } from '../queue/queue.constants';
=======
import { ALL_QUEUES, DLQ_QUEUES, QUEUE } from '../queue/queue.constants';
>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4

type Handler = (...args: unknown[]) => void;

class FakeQueueEvents {
  static instances: FakeQueueEvents[] = [];
  handlers = new Map<string, Handler>();
  constructor(
    public readonly name: string,
    public readonly opts: unknown,
  ) {
    FakeQueueEvents.instances.push(this);
  }
  on(event: string, handler: Handler) {
    this.handlers.set(event, handler);
    return this;
  }
  emit(event: string, payload: unknown) {
    this.handlers.get(event)?.(payload);
  }
  async close() {
    return undefined;
  }
}

jest.mock('bullmq', () => ({
  QueueEvents: jest.fn(
    (name: string, opts: unknown) => new FakeQueueEvents(name, opts),
  ),
}));

describe('QueueMonitorService', () => {
  let service: QueueMonitorService;
  let config: ConfigService;
  let queue: { dlqDepth: jest.Mock; queueCounts: jest.Mock; queue: jest.Mock };
  let metrics: { recordJobEvent: jest.Mock; setQueueDepth: jest.Mock };
  let logSpy: jest.SpyInstance;
  let errorSpy: jest.SpyInstance;
  let warnSpy: jest.SpyInstance;

  beforeEach(() => {
    FakeQueueEvents.instances = [];
    delete process.env.QUEUE_LOG_COMPLETED;
    config = {
      get: (k: string, d?: unknown) =>
        k === 'REDIS_URL' ? 'redis://localhost:6379' : d,
    } as unknown as ConfigService;
    queue = {
      dlqDepth: jest.fn().mockResolvedValue(0),
      queueCounts: jest.fn().mockResolvedValue({
        [QUEUE.NOTIFICATIONS]: { waiting: 3, active: 1 },
      }),
      queue: jest.fn().mockReturnValue({ getJobs: jest.fn().mockResolvedValue([]) }),
    };
    metrics = { recordJobEvent: jest.fn(), setQueueDepth: jest.fn() };
    service = new QueueMonitorService(
      config,
      queue as unknown as QueueService,
      metrics as any,
    );

    // Silence + capture NestJS Logger output for assertions without noisy console output.
    logSpy = jest
      .spyOn(Logger.prototype, 'log')
      .mockImplementation(() => undefined);
    errorSpy = jest
      .spyOn(Logger.prototype, 'error')
      .mockImplementation(() => undefined);
    warnSpy = jest
      .spyOn(Logger.prototype, 'warn')
      .mockImplementation(() => undefined);
  });

  afterEach(() => {
    service.onModuleDestroy();
    jest.restoreAllMocks();
    delete process.env.QUEUE_LOG_COMPLETED;
  });

<<<<<<< HEAD
  it('creates one QueueEvents per queue (all 25 — see queue.constants.ts)', () => {
    service.onModuleInit();
    expect(FakeQueueEvents.instances).toHaveLength(ALL_QUEUES.length);
=======
  it('creates one QueueEvents per queue that a Worker processes - never for the four DLQ parks (P2-3)', () => {
    service.onModuleInit();
    const subscribed = FakeQueueEvents.instances.map((i) => i.name);
    expect(subscribed).toHaveLength(ALL_QUEUES.length - DLQ_QUEUES.length);
    for (const dlq of DLQ_QUEUES) expect(subscribed).not.toContain(dlq);
    for (const q of ALL_QUEUES.filter((x) => !DLQ_QUEUES.includes(x)))
      expect(subscribed).toContain(q);
>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4
  });

  it('does NOT log a `completed` event by default (still counts it for metrics — M14)', () => {
    service.onModuleInit();
    const qe = FakeQueueEvents.instances[0];
    qe.emit('completed', { jobId: 'j1' });
    expect(logSpy).not.toHaveBeenCalledWith(
      expect.stringContaining('completed job=j1'),
    );
    expect(metrics.recordJobEvent).toHaveBeenCalledWith(qe.name, 'completed');
  });

  it('logs `completed` events when QUEUE_LOG_COMPLETED=true', () => {
    process.env.QUEUE_LOG_COMPLETED = 'true';
    service = new QueueMonitorService(
      config,
      queue as unknown as QueueService,
      metrics as any,
    );
    service.onModuleInit();
    const qe = FakeQueueEvents.instances[0];
    expect(qe.handlers.has('completed')).toBe(true);
    qe.emit('completed', { jobId: 'j1' });
    expect(logSpy).toHaveBeenCalledWith(
      expect.stringContaining('completed job=j1'),
    );
  });

<<<<<<< HEAD
  it('always logs `failed` and `stalled` events, regardless of QUEUE_LOG_COMPLETED', () => {
=======
  it('leaves `failed` to the job wrapper (debug only here) and owns `stalled` as a structured warn', () => {
    const debugSpy = jest
      .spyOn(Logger.prototype, 'debug')
      .mockImplementation(() => undefined);
>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4
    service.onModuleInit();
    const qe = FakeQueueEvents.instances[0];
    qe.emit('failed', { jobId: 'j1', failedReason: 'boom' });
    qe.emit('stalled', { jobId: 'j2' });
<<<<<<< HEAD
    expect(errorSpy).toHaveBeenCalledWith(
      expect.stringContaining('failed job=j1: boom'),
    );
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining('stalled job=j2'),
=======
    // Every replica sees every failure through QueueEvents — logging it at
    // error here duplicated the wrapper's one-per-attempt line (LOGGING.md).
    expect(errorSpy).not.toHaveBeenCalled();
    expect(debugSpy).toHaveBeenCalledWith(
      expect.stringContaining('failed job=j1 (QueueEvents): boom'),
    );
    expect(warnSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        event: 'job.stalled',
        message: expect.stringContaining('stalled job=j2'),
        job_id: 'j2',
      }),
>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4
    );
  });

  describe('metrics (M14)', () => {
    it('counts completed/failed/stalled job events UNCONDITIONALLY, even with completed-logging off', () => {
      service.onModuleInit();
      const qe = FakeQueueEvents.instances[0];
      qe.emit('completed', { jobId: 'j0' });
      qe.emit('failed', { jobId: 'j1', failedReason: 'boom' });
      qe.emit('stalled', { jobId: 'j2' });

      expect(metrics.recordJobEvent).toHaveBeenCalledWith(qe.name, 'completed');
      expect(metrics.recordJobEvent).toHaveBeenCalledWith(qe.name, 'failed');
      expect(metrics.recordJobEvent).toHaveBeenCalledWith(qe.name, 'stalled');
    });

    it('refreshes the queue-depth gauge on its own poll interval', async () => {
      jest.useFakeTimers();
      service.onModuleInit();
      await jest.advanceTimersByTimeAsync(30_000);

      expect(queue.queueCounts).toHaveBeenCalled();
      expect(metrics.setQueueDepth).toHaveBeenCalledWith(
        QUEUE.NOTIFICATIONS,
        'waiting',
        3,
      );
      expect(metrics.setQueueDepth).toHaveBeenCalledWith(
        QUEUE.NOTIFICATIONS,
        'active',
        1,
      );
      jest.useRealTimers();
    });
  });

  describe('DLQ depth polling', () => {
    it('polls all FOUR DLQs (not just two — see queue.constants.ts for the corrected count)', async () => {
      jest.useFakeTimers();
      service.onModuleInit();
      await jest.advanceTimersByTimeAsync(30_000);

      const polled = queue.dlqDepth.mock.calls.map((c) => c[0]);
      expect(polled).toEqual(
        expect.arrayContaining([
          QUEUE.NOTIFICATIONS_DLQ,
          QUEUE.WHATSAPP_DLQ,
          QUEUE.CAMPAIGNS_DLQ,
          QUEUE.WEBHOOKS_DLQ,
        ]),
      );
      expect(polled).toHaveLength(4);
      jest.useRealTimers();
    });

    it('warns above the depth threshold', async () => {
      jest.useFakeTimers();
      queue.dlqDepth.mockResolvedValue(200);
      service.onModuleInit();
      await jest.advanceTimersByTimeAsync(30_000);
<<<<<<< HEAD
      expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('ALERT'));
=======
      expect(errorSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          event: 'queue.dlq.depth_high',
          message: expect.stringContaining('ALERT'),
          depth: 200,
        }),
      );
>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4
      jest.useRealTimers();
    });
  });

  // FND-037 — no Worker ever processes a DLQ queue (see DLQ_QUEUES's own doc
  // comment in queue.constants.ts), so BullMQ's removeOnComplete/removeOnFail
  // never fire for a parked job; only an explicit sweep against the stamped
  // `expiresAt` deadline (queue.constants.ts's `dlqExpiresAt`) can actually
  // remove one.
  describe('DLQ retention sweep (FND-037)', () => {
    function fakeJob(id: string, data: Record<string, unknown>) {
      return { id, data, remove: jest.fn().mockResolvedValue(undefined) };
    }

    it('removes a parked job whose expiresAt has passed', async () => {
      const expired = fakeJob('j-expired', { expiresAt: new Date(Date.now() - 1000).toISOString() });
      queue.queue.mockReturnValue({ getJobs: jest.fn().mockResolvedValue([expired]) });

      jest.useFakeTimers();
      service.onModuleInit();
      await jest.advanceTimersByTimeAsync(30_000);
      jest.useRealTimers();
      // Let the fire-and-forget async sweep's microtasks settle.
      await Promise.resolve();
      await Promise.resolve();

      expect(expired.remove).toHaveBeenCalled();
    });

    it('leaves a parked job whose expiresAt has not yet passed', async () => {
      const fresh = fakeJob('j-fresh', { expiresAt: new Date(Date.now() + 60_000).toISOString() });
      queue.queue.mockReturnValue({ getJobs: jest.fn().mockResolvedValue([fresh]) });

      jest.useFakeTimers();
      service.onModuleInit();
      await jest.advanceTimersByTimeAsync(30_000);
      jest.useRealTimers();
      await Promise.resolve();
      await Promise.resolve();

      expect(fresh.remove).not.toHaveBeenCalled();
    });

    it('leaves a job parked BEFORE the fix alone (no expiresAt — old, unenforced retention persists)', async () => {
      const legacy = fakeJob('j-legacy', { originalData: {} }); // no expiresAt field at all
      queue.queue.mockReturnValue({ getJobs: jest.fn().mockResolvedValue([legacy]) });

      jest.useFakeTimers();
      service.onModuleInit();
      await jest.advanceTimersByTimeAsync(30_000);
      jest.useRealTimers();
      await Promise.resolve();
      await Promise.resolve();

      expect(legacy.remove).not.toHaveBeenCalled();
    });

    it('sweeps all four DLQ queues', async () => {
      jest.useFakeTimers();
      service.onModuleInit();
      await jest.advanceTimersByTimeAsync(30_000);
      jest.useRealTimers();
      await Promise.resolve();

      const swept = queue.queue.mock.calls.map((c) => c[0]);
      expect(swept).toEqual(
        expect.arrayContaining([
          QUEUE.NOTIFICATIONS_DLQ,
          QUEUE.WHATSAPP_DLQ,
          QUEUE.CAMPAIGNS_DLQ,
          QUEUE.WEBHOOKS_DLQ,
        ]),
      );
    });

    it('a scan failure for one DLQ does not stop the others from being swept', async () => {
      const expired = fakeJob('j-expired', { expiresAt: new Date(Date.now() - 1000).toISOString() });
      queue.queue.mockImplementation((name: string) =>
        name === QUEUE.WHATSAPP_DLQ
          ? { getJobs: jest.fn().mockRejectedValue(new Error('redis down')) }
          : { getJobs: jest.fn().mockResolvedValue([expired]) },
      );

      jest.useFakeTimers();
      service.onModuleInit();
      await jest.advanceTimersByTimeAsync(30_000);
      jest.useRealTimers();
      await Promise.resolve();
      await Promise.resolve();

      expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('redis down'));
      expect(expired.remove).toHaveBeenCalled();
    });
  });

  it('closes every QueueEvents connection on destroy', () => {
    service.onModuleInit();
    const closeSpies = FakeQueueEvents.instances.map((qe) =>
      jest.spyOn(qe, 'close'),
    );
    service.onModuleDestroy();
    for (const spy of closeSpies) expect(spy).toHaveBeenCalled();
  });
});
