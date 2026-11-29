import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

import { UnrecoverableError } from 'bullmq';

import { JOB_AUTHZ_POLICY } from '../../queue/job-authorization.constants';
import { JOB } from '../../queue/queue.constants';
import { NphiesOutboundProcessor } from './nphies-outbound.processor';
import {
  NPHIES_CERT_SCAN_LOCK_KEY,
  NPHIES_CERT_SCAN_LOCK_TTL_MS,
  NPHIES_SWEEP_LOCK_KEY,
  NPHIES_SWEEP_LOCK_TTL_MS,
  NphiesMaintenanceProcessor,
} from './nphies-maintenance.processor';

const T = '11111111-1111-4111-8111-111111111111';
const M = '22222222-2222-4222-8222-222222222222';
const job = (name: string, data: Record<string, unknown>) =>
  ({ name, data }) as any;

describe('NphiesOutboundProcessor (T081)', () => {
  const build = (authzImpl?: () => Promise<void>) => {
    const transmit = {
      transmit: jest
        .fn()
        .mockResolvedValue({ result: 'SENT', state: 'DELIVERED' }),
    };
    const authz = {
      assertAuthorized: jest.fn(authzImpl ?? (async () => undefined)),
    };
    const eligibility = {
      applyOutcomeForMessage: jest.fn().mockResolvedValue(undefined),
    };
    const authorizations = {
      applyOutcomeForMessage: jest.fn().mockResolvedValue(undefined),
    };
    const claims = {
      applyOutcomeForMessage: jest.fn().mockResolvedValue(undefined),
    };
    const phase6 = {
      applyOutcomeForMessage: jest.fn().mockResolvedValue(undefined),
    };
    return {
      transmit,
      authz,
      eligibility,
      authorizations,
      claims,
      phase6,
      proc: new NphiesOutboundProcessor(
        transmit as any,
        eligibility as any,
        authz as any,
        authorizations as any,
        claims as any,
        phase6 as any,
      ),
    };
  };

  it('authorises the tenant, then transmits by identifiers only', async () => {
    const { proc, transmit, authz, eligibility, authorizations, claims } =
      build();
    const data = { tenantId: T, messageId: M, correlationId: 'corr-1' };
    await proc.process(job(JOB.NPHIES_TRANSMIT, data));
    expect(authz.assertAuthorized).toHaveBeenCalledWith(
      JOB.NPHIES_TRANSMIT,
      data,
    );
    expect(transmit.transmit).toHaveBeenCalledWith(T, M);
    // the outcome is mirrored on the eligibility check that owns the message (T099)
    expect(eligibility.applyOutcomeForMessage).toHaveBeenCalledWith(T, M);
    // and on the prior authorization that owns it, or that a cancel Task is about (T109)
    expect(authorizations.applyOutcomeForMessage).toHaveBeenCalledWith(T, M);
    // and on the claim that owns it, or that a cancel Task is about (T121, T126)
    expect(claims.applyOutcomeForMessage).toHaveBeenCalledWith(T, M);
  });

  it("a suspended tenant's job is refused before anything is read or sent", async () => {
    const { proc, transmit } = build(async () => {
      throw new UnrecoverableError('tenant suspended');
    });
    await expect(
      proc.process(
        job(JOB.NPHIES_TRANSMIT, {
          tenantId: T,
          messageId: M,
          correlationId: 'c',
        }),
      ),
    ).rejects.toThrow('tenant suspended');
    expect(transmit.transmit).not.toHaveBeenCalled();
  });

  it('refuses a payload that is not identifiers only', async () => {
    const { proc, transmit } = build();
    await expect(
      proc.process(
        job(JOB.NPHIES_TRANSMIT, { tenantId: T, correlationId: 'c' }),
      ),
    ).rejects.toBeDefined();
    expect(transmit.transmit).not.toHaveBeenCalled();
  });

  it('refuses an unknown job name permanently', async () => {
    const { proc } = build();
    await expect(
      proc.process(job('nphies.unknown', { tenantId: T })),
    ).rejects.toBeInstanceOf(UnrecoverableError);
  });

  it('does not register a job whose policy carries a feature key (the guard owns the switches)', () => {
    // pinned by job-authorization.constants: TRANSMIT is tenant tier with no featureKey
    expect(JOB_AUTHZ_POLICY[JOB.NPHIES_TRANSMIT]).toEqual({ tier: 'tenant' });
  });
});

describe('NphiesMaintenanceProcessor (T087, F-P3-07)', () => {
  const build = (
    opts: {
      acquire?: string | null;
      sweep?: () => Promise<unknown>;
      authz?: () => Promise<void>;
    } = {},
  ) => {
    const sweeper = {
      sweep: jest.fn(
        opts.sweep ?? (async () => ({ enqueued: 0, stalledBudgetSpent: 0 })),
      ),
      openCounts: jest.fn(async () => ({
        outcomeUnknown: 2,
        stalled: 1,
        quarantine: 3,
        mismatchByCheck: { CURRENCY: 1 },
      })),
    };
    const authz = {
      assertAuthorized: jest.fn(opts.authz ?? (async () => undefined)),
    };
    const lock = {
      acquire: jest.fn(async () =>
        opts.acquire === undefined ? 'tok' : opts.acquire,
      ),
      release: jest.fn(async () => undefined),
      renew: jest.fn(async () => true),
    };
    const metrics = {
      recordNphiesSweepRun: jest.fn(),
      setWorkerHeartbeat: jest.fn(),
      setNphiesOpenCounts: jest.fn(),
      setNphiesCertificateDaysToExpiry: jest.fn(),
    };
    const certScan = {
      scan: jest.fn(async () => ({
        scanned: 1,
        minDaysToExpiry: 5,
        alerts: [{ severity: 'SEV2' }],
      })),
    };
    return {
      certScan,
      sweeper,
      authz,
      lock,
      metrics,
      proc: new NphiesMaintenanceProcessor(
        sweeper as any,
        authz as any,
        lock as any,
        metrics as any,
        certScan as any,
      ),
    };
  };
  const tick = job(JOB.NPHIES_OUTCOME_UNKNOWN_SWEEP, { tenantId: null });

  it('runs the sweep for its job only', async () => {
    const { proc, sweeper } = build();
    await proc.process(tick);
    expect(sweeper.sweep).toHaveBeenCalledTimes(1);
    await expect(
      proc.process(job('nphies.other-job', { tenantId: null })),
    ).rejects.toBeInstanceOf(UnrecoverableError);
    expect(sweeper.sweep).toHaveBeenCalledTimes(1);
  });

  it('holds the cross-instance lock for the run, gives the sweep a keep-alive, and releases the lock', async () => {
    const { proc, sweeper, lock, metrics } = build();
    await proc.process(tick);
    expect(lock.acquire).toHaveBeenCalledWith(
      NPHIES_SWEEP_LOCK_KEY,
      NPHIES_SWEEP_LOCK_TTL_MS,
    );
    expect(NPHIES_SWEEP_LOCK_TTL_MS).toBeLessThan(60_000); // shorter than the one-minute tick
    const opts = (sweeper.sweep.mock.calls as any[][])[0][1];
    await expect(opts.keepAlive()).resolves.toBe(true);
    expect(lock.renew).toHaveBeenCalledWith(
      NPHIES_SWEEP_LOCK_KEY,
      'tok',
      NPHIES_SWEEP_LOCK_TTL_MS,
    );
    expect(lock.release).toHaveBeenCalledWith(NPHIES_SWEEP_LOCK_KEY, 'tok');
    expect(metrics.recordNphiesSweepRun).toHaveBeenCalledWith('completed');
    expect(metrics.setWorkerHeartbeat).toHaveBeenCalledWith(
      'nphies.outcomeUnknownSweep',
    );
  });

  it('publishes the open-work gauges after a completed sweep, and a gauge failure never fails the sweep (T166)', async () => {
    const { proc, sweeper, metrics } = build();
    await proc.process(tick);
    expect(metrics.setNphiesOpenCounts).toHaveBeenCalledWith({
      outcomeUnknown: 2,
      stalled: 1,
      quarantine: 3,
      mismatchByCheck: { CURRENCY: 1 },
    });
    sweeper.openCounts.mockRejectedValueOnce(new Error('db down'));
    await expect(proc.process(tick)).resolves.toBeDefined();
  });

  it('the daily certificate scan runs under its own lock, publishes the minimum days to expiry and a heartbeat (T167)', async () => {
    const { proc, certScan, sweeper, metrics, lock } = build();
    const out = await proc.process(
      job(JOB.NPHIES_CERT_EXPIRY_SCAN, { tenantId: null }),
    );
    expect(out).toEqual({ scanned: 1, alerts: 1 });
    expect(certScan.scan).toHaveBeenCalledTimes(1);
    expect(sweeper.sweep).not.toHaveBeenCalled();
    expect(metrics.setNphiesCertificateDaysToExpiry).toHaveBeenCalledWith(5);
    expect(metrics.setWorkerHeartbeat).toHaveBeenCalledWith(
      'nphies.certExpiryScan',
    );
    expect(lock.acquire).toHaveBeenCalledWith(
      NPHIES_CERT_SCAN_LOCK_KEY,
      NPHIES_CERT_SCAN_LOCK_TTL_MS,
    );
  });

  it('a run that finds the lock held is a counted no-op: the sweep is not called and nothing throws', async () => {
    const { proc, sweeper, lock, metrics } = build({ acquire: null });
    await expect(proc.process(tick)).resolves.toEqual({ skipped: true });
    expect(sweeper.sweep).not.toHaveBeenCalled();
    expect(lock.release).not.toHaveBeenCalled();
    expect(metrics.recordNphiesSweepRun).toHaveBeenCalledWith('skipped_locked');
  });

  it('authorises before it takes the lock or sweeps (a SYSTEM job still goes through the worker gate)', async () => {
    const { proc, sweeper, lock } = build({
      authz: async () => {
        throw new UnrecoverableError('refused');
      },
    });
    await expect(proc.process(tick)).rejects.toThrow('refused');
    expect(lock.acquire).not.toHaveBeenCalled();
    expect(sweeper.sweep).not.toHaveBeenCalled();
  });

  it('a failing sweep is counted, rethrown for the queue wrapper, and still releases the lock', async () => {
    const { proc, lock, metrics } = build({
      sweep: async () => {
        throw new Error('db down');
      },
    });
    await expect(proc.process(tick)).rejects.toThrow('db down');
    expect(lock.release).toHaveBeenCalledWith(NPHIES_SWEEP_LOCK_KEY, 'tok');
    expect(metrics.recordNphiesSweepRun).toHaveBeenCalledWith('failed');
    expect(metrics.setWorkerHeartbeat).not.toHaveBeenCalled();
  });

  it('a sweep that lost its lock is reported as lock_lost, not as completed', async () => {
    const { proc, metrics } = build({
      sweep: async () => ({ enqueued: 1, lockLost: true }),
    });
    await proc.process(tick);
    expect(metrics.recordNphiesSweepRun).toHaveBeenCalledWith('lock_lost');
  });

  it('logs the error class only on failure (never a message that could carry a row)', () => {
    const { proc } = build();
    const warn = jest
      .spyOn((proc as any).logger, 'warn')
      .mockImplementation(() => undefined);
    const err = Object.assign(new Error('detail: tenant 123 member X'), {
      name: 'QueryFailedError',
    });
    proc.onFailed({ name: 'n', id: '1', attemptsMade: 1 } as any, err);
    const line = String(warn.mock.calls[0][0]);
    expect(line).toContain('QueryFailedError');
    expect(line).not.toContain('member X');
    expect(line).not.toContain('tenant 123');
  });
});

describe('where the sweep is scheduled and consumed (F-P3-07: worker process only)', () => {
  const src = (p: string) =>
    readFileSync(join(__dirname, '..', '..', p), 'utf8');
  const stripComments = (s: string) =>
    s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');

  it('the registrar and the processor are providers of the worker module and of no other module', () => {
    const worker = stripComments(src('worker.module.ts'));
    expect(worker).toMatch(/\bNphiesMaintenanceProcessor,/);
    expect(worker).toMatch(/\bScheduleRegistrarService,/);

    const offenders: string[] = [];
    const walk = (dir: string) => {
      for (const e of readdirSync(dir, { withFileTypes: true })) {
        const full = join(dir, e.name);
        if (e.isDirectory()) walk(full);
        else if (/\.ts$/.test(e.name) && !/\.spec\.ts$/.test(e.name)) {
          const text = stripComments(readFileSync(full, 'utf8'));
          const isDefinition =
            /schedule-registrar\.service\.ts$|nphies-maintenance\.processor\.ts$/.test(
              full,
            );
          const isWorkerModule = /[\\/]worker\.module\.ts$/.test(full);
          if (
            !isDefinition &&
            !isWorkerModule &&
            /\b(ScheduleRegistrarService|NphiesMaintenanceProcessor)\b/.test(
              text,
            )
          ) {
            offenders.push(full);
          }
        }
      }
    };
    walk(join(__dirname, '..', '..'));
    expect(offenders).toEqual([]);
  });

  it('the API root module imports neither the worker module nor the registrar, and the NPHIES module declares no processor', () => {
    const app = stripComments(src('app.module.ts'));
    expect(app).not.toMatch(
      /WorkerModule|ScheduleRegistrar|NphiesMaintenanceProcessor/,
    );
    const nphies = stripComments(src('modules/nphies/nphies.module.ts'));
    expect(nphies).not.toMatch(
      /Processor|ScheduleRegistrar|addRepeatable|NPHIES_OUTCOME_UNKNOWN_SWEEP/,
    );
  });

  it('only the registrar adds the sweep as a repeatable', () => {
    const registrar = stripComments(
      src('worker/schedule-registrar.service.ts'),
    );
    expect(registrar).toMatch(
      /addRepeatable\(\s*QUEUE\.NPHIES_MAINTENANCE,\s*JOB\.NPHIES_OUTCOME_UNKNOWN_SWEEP,\s*\{ tenantId: null \},\s*'\* \* \* \* \*',?\s*\)/,
    );
  });
});
