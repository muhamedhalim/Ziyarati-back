<<<<<<< HEAD
import { PaymentsProcessor } from './payments.processor';
import { DistributedLockService } from '../../queue/distributed-lock.service';
import { PaymentReconciliationService } from '../../modules/payments/payment-reconciliation.service';
import { MetricsService } from '../../metrics/metrics.service';
=======
import { UnrecoverableError } from 'bullmq';

import { PaymentsProcessor } from './payments.processor';
import { DistributedLockService } from '../../queue/distributed-lock.service';
import { JOB } from '../../queue/queue.constants';
import { PaymentReconciliationService } from '../../modules/payments/payment-reconciliation.service';
import { ProviderReconciliationService } from '../../modules/payments/reconciliation/provider-reconciliation.service';
import { MetricsService } from '../../metrics/metrics.service';
import { PaymentOutcomeService } from '../payment-outcome.service';
>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4

describe('PaymentsProcessor', () => {
  const build = (lockToken: string | null) => {
    const lock = {
      acquire: jest.fn().mockResolvedValue(lockToken),
      release: jest.fn().mockResolvedValue(undefined),
    };
    const reconciliation = {
      reconcileStalePending: jest.fn().mockResolvedValue({ verified: 3 }),
<<<<<<< HEAD
    };
    const metrics = { setWorkerHeartbeat: jest.fn() };
    const processor = new PaymentsProcessor(
      reconciliation as unknown as PaymentReconciliationService,
      lock as unknown as DistributedLockService,
      metrics as unknown as MetricsService,
    );
    return { processor, lock, reconciliation, metrics };
=======
      reconcileStaleSubscriptionInvoices: jest.fn().mockResolvedValue({
        scanned: 0,
        settled: 0,
        released: 0,
        stillClaimed: 0,
      }),
    };
    const providerReconciliation = {
      enabled: true,
      run: jest.fn().mockResolvedValue({ merchants: [], exceptions: 0 }),
    };
    const metrics = { setWorkerHeartbeat: jest.fn() };
    const outcome = {
      process: jest
        .fn()
        .mockResolvedValue({ applied: true, outcome: 'paid', consumers: [] }),
    };
    const processor = new PaymentsProcessor(
      reconciliation as unknown as PaymentReconciliationService,
      providerReconciliation as unknown as ProviderReconciliationService,
      outcome as unknown as PaymentOutcomeService,
      lock as unknown as DistributedLockService,
      metrics as unknown as MetricsService,
    );
    return {
      processor,
      lock,
      reconciliation,
      providerReconciliation,
      metrics,
      outcome,
    };
>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4
  };

  it('acquires the lock, runs the reconciliation sweep, and releases the lock afterwards', async () => {
    const { processor, lock, reconciliation, metrics } = build('token-abc');

    const result = await processor.process({} as any);

    expect(reconciliation.reconcileStalePending).toHaveBeenCalled();
<<<<<<< HEAD
    expect(result).toEqual({ verified: 3 });
=======
    expect(
      reconciliation.reconcileStaleSubscriptionInvoices,
    ).toHaveBeenCalled();
    expect(result).toEqual({
      verified: 3,
      subscriptions: { scanned: 0, settled: 0, released: 0, stillClaimed: 0 },
    });
>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4
    expect(lock.release).toHaveBeenCalledWith(
      'lock:payments-reconcile',
      'token-abc',
    );
    expect(metrics.setWorkerHeartbeat).toHaveBeenCalledWith(
      'payments.reconcile',
    );
  });

  it('skips the sweep when the lock is already held elsewhere (overlapping run, M9)', async () => {
    const { processor, reconciliation, lock } = build(null);

    const result = await processor.process({} as any);

    expect(reconciliation.reconcileStalePending).not.toHaveBeenCalled();
<<<<<<< HEAD
=======
    expect(
      reconciliation.reconcileStaleSubscriptionInvoices,
    ).not.toHaveBeenCalled();
>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4
    expect(result).toEqual({ skipped: true });
    expect(lock.release).not.toHaveBeenCalled();
  });

  it('still releases the lock if the reconciliation sweep throws', async () => {
    const { processor, lock, reconciliation } = build('token-xyz');
    reconciliation.reconcileStalePending.mockRejectedValueOnce(
      new Error('gateway down'),
    );

    await expect(processor.process({} as any)).rejects.toThrow('gateway down');
    expect(lock.release).toHaveBeenCalledWith(
      'lock:payments-reconcile',
      'token-xyz',
    );
  });
<<<<<<< HEAD
=======

  it('T084 — still releases the lock if the subscription-invoice sweep throws', async () => {
    const { processor, lock, reconciliation } = build('token-sub');
    reconciliation.reconcileStaleSubscriptionInvoices.mockRejectedValueOnce(
      new Error('provider down'),
    );

    await expect(processor.process({} as any)).rejects.toThrow('provider down');
    expect(lock.release).toHaveBeenCalledWith(
      'lock:payments-reconcile',
      'token-sub',
    );
  });

  // REL-005 — the queue now carries a second job type. Dispatch is by NAME; the
  // sweep used to run for ANY job on this queue.
  describe('payments.outcome (REL-005)', () => {
    const outcomeJob = (data: Record<string, unknown> = {}) =>
      ({
        name: JOB.PAYMENTS_OUTCOME,
        attemptsMade: 0,
        data: {
          tenantId: 't1',
          paymentId: 'p1',
          outcome: 'paid',
          ...data,
        },
      }) as any;

    it('routes the job to PaymentOutcomeService and NEVER runs (or locks) the reconciliation sweep', async () => {
      const { processor, outcome, lock, reconciliation } = build('token');

      const result = await processor.process(outcomeJob());

      expect(outcome.process).toHaveBeenCalledWith({
        tenantId: 't1',
        paymentId: 'p1',
        outcome: 'paid',
      });
      expect(result).toEqual({ applied: true, outcome: 'paid', consumers: [] });
      expect(lock.acquire).not.toHaveBeenCalled();
      expect(reconciliation.reconcileStalePending).not.toHaveBeenCalled();
      expect(
        reconciliation.reconcileStaleSubscriptionInvoices,
      ).not.toHaveBeenCalled();
    });

    it('does not stamp a worker heartbeat (event-driven: a quiet hour is not a dead worker)', async () => {
      const { processor, metrics } = build('token');
      await processor.process(outcomeJob());
      expect(metrics.setWorkerHeartbeat).not.toHaveBeenCalled();
    });

    it('rejects a malformed payload permanently (UnrecoverableError) before touching any consumer', async () => {
      const { processor, outcome } = build('token');

      await expect(
        processor.process(outcomeJob({ paymentId: '' })),
      ).rejects.toBeInstanceOf(UnrecoverableError);
      expect(outcome.process).not.toHaveBeenCalled();
    });

    it('lets a consumer failure propagate so BullMQ retries the job', async () => {
      const { processor, outcome } = build('token');
      outcome.process.mockRejectedValueOnce(new Error('db down'));

      await expect(processor.process(outcomeJob())).rejects.toThrow('db down');
    });

    describe('payments.expireUnpaidBookings (decision D-2)', () => {
      const expiryJob = { name: JOB.PAYMENTS_EXPIRE_UNPAID_BOOKINGS } as any;
      const withExpiry = (ttl?: number) => {
        const { processor, reconciliation, lock, outcome, metrics } = build('t');
        const expire = jest
          .fn()
          .mockResolvedValue({ scanned: 2, expired: 2, skipped: 0 });
        const p = processor as any;
        p.appointments = { expireUnpaidBookings: expire };
        p.appConfig = { get: jest.fn().mockReturnValue(ttl) };
        return { p: processor, expire, reconciliation, lock, outcome, metrics };
      };

      it('runs the expiry with the configured TTL, and never the payment sweep', async () => {
        const { p, expire, reconciliation, lock } = withExpiry(20);
        const res = await p.process(expiryJob);
        expect(expire).toHaveBeenCalledWith(20);
        expect(res).toMatchObject({ expired: 2 });
        expect(reconciliation.reconcileStalePending).not.toHaveBeenCalled();
        expect(lock.acquire).not.toHaveBeenCalled();
      });

      it('defaults to 15 minutes when the setting is absent', async () => {
        const { p, expire } = withExpiry(undefined);
        await p.process(expiryJob);
        expect(expire).toHaveBeenCalledWith(15);
      });

      it('is a harmless no-op where the appointment service is not wired', async () => {
        const { processor } = build('t');
        expect(await processor.process(expiryJob)).toEqual({
          skipped: 'not_wired',
        });
      });
    });

    it('any other job name still runs the sweep (backward compatible with the repeatable job)', async () => {
      const { processor, reconciliation, outcome } = build('token');
      await processor.process({ name: JOB.PAYMENTS_RECONCILE } as any);
      expect(reconciliation.reconcileStalePending).toHaveBeenCalled();
      expect(outcome.process).not.toHaveBeenCalled();
    });

    describe('exhaustion alert', () => {
      it('raises an ALERT once the retry budget is spent', () => {
        const { processor } = build('token');
        const logger = (processor as any).logger as { error: jest.Mock };
        logger.error = jest.fn();

        processor.onFailed(
          {
            name: JOB.PAYMENTS_OUTCOME,
            id: 'j1',
            attemptsMade: 12,
            opts: { attempts: 12 },
            data: { paymentId: 'p1' },
          } as any,
          new Error('db down'),
        );

        expect(logger.error).toHaveBeenCalledWith(
          expect.stringContaining(
            'ALERT: payments.outcome job=j1 is EXHAUSTED',
          ),
        );
        expect(logger.error).toHaveBeenCalledWith(
          expect.stringContaining('p1'),
        );
      });

      it('raises an ALERT for an unrecoverable rejection even on the first attempt', () => {
        const { processor } = build('token');
        const logger = (processor as any).logger as { error: jest.Mock };
        logger.error = jest.fn();

        processor.onFailed(
          {
            name: JOB.PAYMENTS_OUTCOME,
            id: 'j2',
            attemptsMade: 1,
            opts: { attempts: 12 },
            data: { paymentId: 'p2' },
          } as any,
          new UnrecoverableError('bad payload'),
        );

        expect(logger.error).toHaveBeenCalledWith(
          expect.stringContaining('EXHAUSTED'),
        );
      });

      it('stays quiet (no error line at all; the job wrapper owns the per-attempt failure line) while retries remain', () => {
        const { processor } = build('token');
        const logger = (processor as any).logger as { error: jest.Mock };
        logger.error = jest.fn();

        processor.onFailed(
          {
            name: JOB.PAYMENTS_OUTCOME,
            id: 'j3',
            attemptsMade: 2,
            opts: { attempts: 12 },
            data: { paymentId: 'p3' },
          } as any,
          new Error('transient'),
        );

        // The ordinary per-attempt failure line is written by the job wrapper
        // (common/logging/job-instrumentation.ts), not by this handler.
        expect(logger.error).not.toHaveBeenCalled();
        expect(logger.error).not.toHaveBeenCalledWith(
          expect.stringContaining('ALERT'),
        );
      });

      it('never alerts for the reconciliation sweep', () => {
        const { processor } = build('token');
        const logger = (processor as any).logger as { error: jest.Mock };
        logger.error = jest.fn();

        processor.onFailed(
          {
            name: JOB.PAYMENTS_RECONCILE,
            id: 'j4',
            attemptsMade: 5,
            opts: { attempts: 5 },
            data: {},
          } as any,
          new Error('x'),
        );

        // The ordinary per-attempt failure line is written by the job wrapper
        // (common/logging/job-instrumentation.ts), not by this handler.
        expect(logger.error).not.toHaveBeenCalled();
      });
    });
  });

  describe('payments.providerReconcile (Tap Phase 5)', () => {
    const job = (lookbackDays?: number) =>
      ({
        name: JOB.PAYMENTS_PROVIDER_RECONCILE,
        data: { tenantId: null, ...(lookbackDays ? { lookbackDays } : {}) },
      }) as any;

    it("runs the provider reconciliation under ITS OWN lock, with the job's look-back, and stamps its own heartbeat", async () => {
      const {
        processor,
        lock,
        providerReconciliation,
        reconciliation,
        metrics,
      } = build('tok-1');

      const result = await processor.process(job(30));

      expect(lock.acquire).toHaveBeenCalledWith(
        'lock:payments-provider-reconcile',
        expect.any(Number),
      );
      expect(providerReconciliation.run).toHaveBeenCalledWith({
        lookbackDays: 30,
      });
      expect(result).toEqual({ merchants: [], exceptions: 0 });
      expect(lock.release).toHaveBeenCalledWith(
        'lock:payments-provider-reconcile',
        'tok-1',
      );
      expect(metrics.setWorkerHeartbeat).toHaveBeenCalledWith(
        'payments.providerReconcile',
      );
      // never the 10-minute sweep, and never that sweep's lock
      expect(reconciliation.reconcileStalePending).not.toHaveBeenCalled();
      expect(lock.acquire).not.toHaveBeenCalledWith(
        'lock:payments-reconcile',
        expect.anything(),
      );
    });

    it('defaults to the daily look-back when the job does not say', async () => {
      const { processor, providerReconciliation } = build('tok-1');
      await processor.process(job());
      expect(providerReconciliation.run).toHaveBeenCalledWith({
        lookbackDays: 3,
      });
    });

    it('does nothing — and takes no lock — while Tap is not the active provider', async () => {
      const { processor, lock, providerReconciliation } = build('tok-1');
      providerReconciliation.enabled = false;

      expect(await processor.process(job())).toEqual({
        skipped: 'tap_not_active',
      });
      expect(lock.acquire).not.toHaveBeenCalled();
      expect(providerReconciliation.run).not.toHaveBeenCalled();
    });

    it('skips when another replica already holds the lock', async () => {
      const { processor, providerReconciliation, lock } = build(null);
      expect(await processor.process(job())).toEqual({ skipped: true });
      expect(providerReconciliation.run).not.toHaveBeenCalled();
      expect(lock.release).not.toHaveBeenCalled();
    });

    it('releases the lock even when the run throws, and does not stamp a heartbeat', async () => {
      const { processor, providerReconciliation, lock, metrics } =
        build('tok-1');
      providerReconciliation.run.mockRejectedValue(new Error('boom'));

      await expect(processor.process(job())).rejects.toThrow('boom');
      expect(lock.release).toHaveBeenCalledWith(
        'lock:payments-provider-reconcile',
        'tok-1',
      );
      expect(metrics.setWorkerHeartbeat).not.toHaveBeenCalled();
    });
  });
>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4
});
