import { UnrecoverableError } from 'bullmq';

import { EmailDeliveryService } from './email-delivery.service';
import { EmailProviderFactory } from './providers/email-provider.factory';
import {
  createMockRepository,
  createMockDataSource,
  createMockEntityManager,
  MockRepository,
  MockDataSource,
  MockEntityManager,
} from '../../../test/utils/mock-factories';

// SUB-11 — a free-trial message's ledger row only knew its email was queued.
describe('EmailDeliveryService — the provider outcome is copied onto the free-trial ledger', () => {
  const MESSAGE_ID = '3f2b9c1e-8a47-4d6a-9b0e-1c2d3e4f5a6b';
  const TRIAL_KEY = `trial-msg:${MESSAGE_ID}:email`;

  let service: EmailDeliveryService;
  let logs: MockRepository;
  let manager: MockEntityManager;
  let dataSource: MockDataSource;
  const provider = { name: 'ses', send: jest.fn() };

  beforeEach(() => {
    logs = createMockRepository();
    manager = createMockEntityManager();
    dataSource = createMockDataSource(manager);
    provider.send.mockReset();
    service = new EmailDeliveryService(
      logs as never,
      { resolve: () => provider } as unknown as EmailProviderFactory,
      { get: jest.fn(() => undefined) } as never,
      dataSource as never,
    );
    (manager.query as jest.Mock).mockResolvedValueOnce([{ id: 'row-1' }]); // the claim is won
  });

  const job = (key: string) =>
    ({
      tenantId: 't1',
      to: 'a@b.com',
      template: 'trial_engagement',
      idempotencyKey: key,
    }) as never;
  const ledgerWrites = () =>
    (dataSource.query as jest.Mock).mock.calls.filter(([sql]) =>
      String(sql).includes('trial_engagement_messages'),
    );

  it('provider accepted: marks the ledger email SENT with the provider id', async () => {
    provider.send.mockResolvedValue({
      success: true,
      providerMessageId: 'ses-123',
    });

    await service.deliver(job(TRIAL_KEY));

    const writes = ledgerWrites();
    expect(writes).toHaveLength(1);
    expect(writes[0][0]).toContain(`email_status = 'SENT'`);
    expect(writes[0][0]).toContain('sent_at = now()');
    expect(writes[0][1]).toEqual([MESSAGE_ID, 'ses-123']);
  });

  it('a transient failure marks the email FAILED but does NOT fail the message — the job will retry', async () => {
    provider.send.mockResolvedValue({
      success: false,
      error: 'throttled',
      transient: true,
    });

    await expect(service.deliver(job(TRIAL_KEY))).rejects.toThrow();

    const [sql, params] = ledgerWrites()[0];
    expect(sql).toContain(`email_status = 'FAILED'`);
    expect(params).toEqual([MESSAGE_ID, false, 'throttled']); // $2 = permanent
  });

  it('a permanent failure also fails the message itself — nothing will retry it', async () => {
    provider.send.mockResolvedValue({
      success: false,
      error: 'bad recipient',
      transient: false,
    });

    await expect(service.deliver(job(TRIAL_KEY))).rejects.toBeInstanceOf(
      UnrecoverableError,
    );

    const [, params] = ledgerWrites()[0];
    expect(params).toEqual([MESSAGE_ID, true, 'bad recipient']);
  });

  it('never touches the ledger for any other email', async () => {
    provider.send.mockResolvedValue({ success: true, providerMessageId: 'x' });

    await service.deliver(job('welcome:a@b.com:t1'));

    expect(ledgerWrites()).toHaveLength(0);
  });

  it('a failure to mirror the outcome never fails the already-sent email', async () => {
    provider.send.mockResolvedValue({ success: true, providerMessageId: 'x' });
    (dataSource.query as jest.Mock).mockRejectedValueOnce(new Error('db blip'));

    await expect(service.deliver(job(TRIAL_KEY))).resolves.toBeUndefined();
  });

  describe('recordProviderFeedback (SES bounce / complaint)', () => {
    it('moves only a still-SENT log row, and reflects it on the trial ledger', async () => {
      // postgres answers UPDATE … RETURNING with [rows, affected]
      (dataSource.query as jest.Mock).mockResolvedValueOnce([
        [
          { idempotency_key: TRIAL_KEY },
          { idempotency_key: 'welcome:a@b.com:t1' },
        ],
        2,
      ]);

      await expect(
        service.recordProviderFeedback('ses-123', 'BOUNCED'),
      ).resolves.toBe(true);

      const calls = (dataSource.query as jest.Mock).mock.calls;
      expect(calls[0][0]).toContain(`status = 'SENT'`);
      expect(calls[0][1]).toEqual(['ses-123', 'BOUNCED']);
      // only the trial row reaches the ledger
      expect(calls).toHaveLength(2);
      expect(calls[1][1]).toEqual([MESSAGE_ID, 'BOUNCED']);
    });

    it('returns false (and writes nothing more) when no log row matches the provider id', async () => {
      (dataSource.query as jest.Mock).mockResolvedValueOnce([[], 0]);
      await expect(
        service.recordProviderFeedback('unknown', 'COMPLAINED'),
      ).resolves.toBe(false);
      expect((dataSource.query as jest.Mock).mock.calls).toHaveLength(1);
    });

    it('also copes with a driver that returns the bare row array', async () => {
      (dataSource.query as jest.Mock).mockResolvedValueOnce([
        { idempotency_key: TRIAL_KEY },
      ]);
      await expect(
        service.recordProviderFeedback('ses-1', 'COMPLAINED'),
      ).resolves.toBe(true);
    });
  });
});
