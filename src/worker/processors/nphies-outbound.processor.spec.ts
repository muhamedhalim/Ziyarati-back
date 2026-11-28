import { UnrecoverableError } from 'bullmq';

import { JOB_AUTHZ_POLICY } from '../../queue/job-authorization.constants';
import { JOB } from '../../queue/queue.constants';
import { NphiesOutboundProcessor } from './nphies-outbound.processor';
import { NphiesMaintenanceProcessor } from './nphies-maintenance.processor';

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
    return {
      transmit,
      authz,
      proc: new NphiesOutboundProcessor(transmit as any, authz as any),
    };
  };

  it('authorises the tenant, then transmits by identifiers only', async () => {
    const { proc, transmit, authz } = build();
    const data = { tenantId: T, messageId: M, correlationId: 'corr-1' };
    await proc.process(job(JOB.NPHIES_TRANSMIT, data));
    expect(authz.assertAuthorized).toHaveBeenCalledWith(
      JOB.NPHIES_TRANSMIT,
      data,
    );
    expect(transmit.transmit).toHaveBeenCalledWith(T, M);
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

describe('NphiesMaintenanceProcessor (T087)', () => {
  it('runs the sweep for its job only', async () => {
    const sweeper = { sweep: jest.fn().mockResolvedValue({ enqueued: 0 }) };
    const authz = { assertAuthorized: jest.fn().mockResolvedValue(undefined) };
    const proc = new NphiesMaintenanceProcessor(sweeper as any, authz as any);
    await proc.process(
      job(JOB.NPHIES_OUTCOME_UNKNOWN_SWEEP, { tenantId: null }),
    );
    expect(sweeper.sweep).toHaveBeenCalledTimes(1);
    await expect(
      proc.process(job('nphies.cert.expiry-scan', { tenantId: null })),
    ).rejects.toBeInstanceOf(UnrecoverableError);
    expect(sweeper.sweep).toHaveBeenCalledTimes(1);
  });
});
