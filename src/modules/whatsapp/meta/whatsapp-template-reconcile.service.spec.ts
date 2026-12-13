import { AppError, ErrorCode } from '../../../common/errors';
import { WhatsappTemplateReconcileService } from './whatsapp-template-reconcile.service';

describe('WhatsappTemplateReconcileService (daily template reconciliation)', () => {
  let accounts: { find: jest.Mock };
  let sync: { syncAccount: jest.Mock };
  let queue: { enqueueWhatsappTemplateSync: jest.Mock };
  let service: WhatsappTemplateReconcileService;

  beforeEach(() => {
    accounts = { find: jest.fn().mockResolvedValue([]) };
    sync = { syncAccount: jest.fn().mockResolvedValue({ fetched: 3 }) };
    queue = { enqueueWhatsappTemplateSync: jest.fn().mockResolvedValue({}) };
    service = new WhatsappTemplateReconcileService(
      accounts as never,
      sync as never,
      queue as never,
    );
  });

  it('queues ONE staggered, tenant-scoped sync per (clinic, WABA), idempotent per day', async () => {
    accounts.find.mockResolvedValue([
      { id: 'a1', waba_id: 'w1', tenant: { id: 't1' } },
      { id: 'a2', waba_id: 'w1', tenant: { id: 't1' } }, // same WABA, same clinic
      { id: 'a3', waba_id: 'w2', tenant: { id: 't1' } },
      { id: 'b1', waba_id: 'w3', tenant: { id: 't2' } },
    ]);
    await expect(
      service.fanOut(new Date('2026-12-13T01:40:00Z')),
    ).resolves.toBe(3);

    const calls = queue.enqueueWhatsappTemplateSync.mock.calls;
    expect(calls.map((c) => c[0])).toEqual([
      { tenantId: 't1', accountId: 'a1' },
      { tenantId: 't1', accountId: 'a3' },
      { tenantId: 't2', accountId: 'b1' },
    ]);
    expect(calls[0][1]).toEqual({
      jobId: 'wa-tpl-sync-a1-2026-12-13',
      delay: 0,
    });
    expect(calls[2][1].delay).toBeGreaterThan(calls[1][1].delay);
    // Only live, active, connected accounts with a WABA.
    expect(accounts.find.mock.calls[0][0].where).toMatchObject({
      is_active: true,
      connection_status: 'CONNECTED',
    });
  });

  it('one queue failure does not stop the others', async () => {
    accounts.find.mockResolvedValue([
      { id: 'a1', waba_id: 'w1', tenant: { id: 't1' } },
      { id: 'b1', waba_id: 'w2', tenant: { id: 't2' } },
    ]);
    queue.enqueueWhatsappTemplateSync.mockRejectedValueOnce(new Error('redis'));
    await expect(service.fanOut()).resolves.toBe(1);
  });

  it('syncOne pulls that clinic account through the ordinary sync', async () => {
    await expect(service.syncOne('t1', 'a1')).resolves.toEqual({
      synced: true,
      reason: 'fetched=3',
    });
    expect(sync.syncAccount).toHaveBeenCalledWith('t1', 'a1');
  });

  it('a Meta refusal (4xx) is recorded, not retried — the next daily run retries', async () => {
    sync.syncAccount.mockRejectedValueOnce(
      new AppError(ErrorCode.UNPROCESSABLE_ENTITY, {
        message: 'token expired',
      }),
    );
    await expect(service.syncOne('t1', 'a1')).resolves.toEqual({
      synced: false,
      reason: 'refused',
    });
  });

  it.each([
    ['a 429', new AppError(ErrorCode.RATE_LIMITED, { message: 'slow down' })],
    [
      'a Meta rate-limit code on a 4xx',
      new AppError(ErrorCode.UNPROCESSABLE_ENTITY, {
        message: 'throttled',
        publicContext: { meta: { kind: 'rate_limited', metaCode: 80008 } },
      }),
    ],
  ])(
    'a THROTTLE (%s) is rethrown so the queue retries it with backoff the same day',
    async (_label, err) => {
      sync.syncAccount.mockRejectedValueOnce(err);
      await expect(service.syncOne('t1', 'a1')).rejects.toBe(err);
    },
  );

  it('an infrastructure failure is rethrown so the queue retries it', async () => {
    sync.syncAccount.mockRejectedValueOnce(new Error('db down'));
    await expect(service.syncOne('t1', 'a1')).rejects.toThrow('db down');
  });
});
