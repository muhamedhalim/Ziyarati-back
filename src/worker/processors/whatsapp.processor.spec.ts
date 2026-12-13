import { WhatsappProcessor } from './whatsapp.processor';
import { WhatsappExecutionService } from '../../modules/whatsapp/whatsapp-execution.service';
import { WorkerAuthorizationService } from '../../queue/worker-authorization.service';
import { TenantContextService } from '../../core/tenant-context/tenant-context.service';
import { QueueService } from '../../queue/queue.service';
import { JOB } from '../../queue/queue.constants';
import { WHATSAPP_DELIVERY_STATUS } from '../../modules/whatsapp/whatsapp.constants';

/**
 * T050 — `WhatsappSendJob` (job-data.interface.ts) was not reshaped by Wave 2;
 * this proves a job carrying only the fields a PRE-Wave-2 producer would have
 * populated (no `logId`, no `correlationId`, no `payload.variables`) still
 * flows through the modified processor (FND-022: throw-on-FAILED + DLQ on
 * exhaustion) without crashing on a payload it wasn't holding before.
 */
describe('WhatsappProcessor — pre-deployment payload compatibility (T050)', () => {
  let exec: { sendTemplateMessage: jest.Mock };
  let authz: { assertAuthorized: jest.Mock };
  let ctx: TenantContextService;
  let queue: { enqueueWhatsappDlq: jest.Mock };
  let processor: WhatsappProcessor;

  const OLD_SHAPE_JOB = {
    name: JOB.WHATSAPP_SEND,
    data: {
      tenantId: 't1',
      templateId: 'tpl1',
      payload: { toWaId: '966500000000' },
      // no logId, no correlationId, no payload.variables — matches the
      // shape a producer enqueued before logId/variables existed.
    },
    attemptsMade: 0,
    opts: { attempts: 3 },
  } as any;

  let templateBulk: { runSlice: jest.Mock; markWorkerFailed: jest.Mock };
  const templateReconcile = {
    fanOut: jest.fn().mockResolvedValue(2),
    syncOne: jest.fn().mockResolvedValue({ synced: true }),
  };

  beforeEach(() => {
    templateBulk = {
      runSlice: jest.fn().mockResolvedValue({ status: 'completed' }),
      markWorkerFailed: jest.fn().mockResolvedValue(undefined),
    };
    exec = {
      sendTemplateMessage: jest
        .fn()
        .mockResolvedValue({ status: WHATSAPP_DELIVERY_STATUS.SENT }),
    };
    ctx = new TenantContextService();
    authz = { assertAuthorized: jest.fn().mockResolvedValue(undefined) };
    queue = { enqueueWhatsappDlq: jest.fn().mockResolvedValue(undefined) };
    processor = new WhatsappProcessor(
      exec as unknown as WhatsappExecutionService,
      ctx,
      authz as unknown as WorkerAuthorizationService,
      queue as unknown as QueueService,
      {} as never, // WhatsappCoexistenceSyncService — only the coexistence-sync job uses it
      templateBulk as never,
      templateReconcile as never,
    );
  });

  describe('template reconciliation jobs', () => {
    it('the daily sweep only fans out', async () => {
      await expect(
        processor.process({
          id: 'r1',
          name: 'whatsapp.templateReconcile',
          data: { tenantId: null },
          attemptsMade: 0,
          opts: {},
        } as any),
      ).resolves.toBe(2);
      expect(templateReconcile.fanOut).toHaveBeenCalled();
      expect(exec.sendTemplateMessage).not.toHaveBeenCalled();
    });

    it('a per-WABA sync job runs that clinic account sync, authorized for the tenant', async () => {
      await processor.process({
        id: 's1',
        name: 'whatsapp.templateSync',
        data: { tenantId: 't1', accountId: 'acc-1' },
        attemptsMade: 0,
        opts: {},
      } as any);
      expect(authz.assertAuthorized).toHaveBeenCalledWith(
        'whatsapp.templateSync',
        expect.objectContaining({ tenantId: 't1' }),
      );
      expect(templateReconcile.syncOne).toHaveBeenCalledWith('t1', 'acc-1');
    });
  });

  describe('whatsapp.templateBulkSubmit (library bulk-submit run)', () => {
    const BULK_JOB = {
      id: 'wa-tpl-bulk-run-1-1',
      name: 'whatsapp.templateBulkSubmit',
      data: { tenantId: 't1', bulkJobId: 'run-1' },
      attemptsMade: 0,
      opts: { attempts: 3 },
    } as any;

    it('runs one slice of the run in tenant context, never the template send path', async () => {
      const result = await processor.process(BULK_JOB);
      expect(templateBulk.runSlice).toHaveBeenCalledWith('t1', 'run-1');
      expect(exec.sendTemplateMessage).not.toHaveBeenCalled();
      expect(result).toEqual({ status: 'completed' });
    });

    it('stops (never strands as running) a run whose slice exhausted its retries', async () => {
      await processor.onFailed(
        { ...BULK_JOB, attemptsMade: 3 },
        new Error('db down'),
      );
      expect(templateBulk.markWorkerFailed).toHaveBeenCalledWith('t1', 'run-1');
    });

    it('leaves the run alone while BullMQ still has retries', async () => {
      await processor.onFailed(
        { ...BULK_JOB, attemptsMade: 1 },
        new Error('db down'),
      );
      expect(templateBulk.markWorkerFailed).not.toHaveBeenCalled();
    });
  });

  it('processes an old-shape job (no logId/correlationId/variables) without crashing', async () => {
    const result = await processor.process(OLD_SHAPE_JOB);

    expect(result).toEqual({ status: WHATSAPP_DELIVERY_STATUS.SENT });
    expect(exec.sendTemplateMessage).toHaveBeenCalledWith(
      't1',
      'tpl1',
      OLD_SHAPE_JOB.data.payload,
      undefined, // logId absent → no {logId} option passed
    );
  });

  it('still converts a returned FAILED status into a throw for an old-shape job (FND-022)', async () => {
    exec.sendTemplateMessage.mockResolvedValueOnce({
      status: WHATSAPP_DELIVERY_STATUS.FAILED,
      error: 'provider down',
    });

    await expect(processor.process(OLD_SHAPE_JOB)).rejects.toThrow(
      'provider down',
    );
  });

  it('[IDM-07] an ambiguous FAILED result completes the job (no throw => no retry => no resend)', async () => {
    exec.sendTemplateMessage.mockResolvedValueOnce({
      status: WHATSAPP_DELIVERY_STATUS.FAILED,
      error: 'Meta API timeout',
      ambiguous: true,
    });
    await expect(processor.process(OLD_SHAPE_JOB)).resolves.toMatchObject({
      ambiguous: true,
    });
  });

  it('[IDM-07] a permanent Meta refusal completes the job (the row is already FAILED)', async () => {
    exec.sendTemplateMessage.mockResolvedValueOnce({
      status: WHATSAPP_DELIVERY_STATUS.FAILED,
      error: 'template paused',
      errorCode: 132015,
    });
    await expect(processor.process(OLD_SHAPE_JOB)).resolves.toBeDefined();
  });

  it('[IDM-07] a definite transient refusal still throws so BullMQ retries', async () => {
    exec.sendTemplateMessage.mockResolvedValueOnce({
      status: WHATSAPP_DELIVERY_STATUS.FAILED,
      error: 'throttled',
      errorCode: 130429,
    });
    await expect(processor.process(OLD_SHAPE_JOB)).rejects.toThrow('throttled');
  });

  it('[IDM-07] exhausted retries settle the re-queued row as FAILED before parking in the DLQ', async () => {
    (exec as any).failQueuedSend = jest.fn().mockResolvedValue(undefined);
    const job = {
      ...OLD_SHAPE_JOB,
      data: { ...OLD_SHAPE_JOB.data, logId: 'log-9' },
      attemptsMade: 3,
    };
    await processor.onFailed(job, new Error('throttled'));
    expect((exec as any).failQueuedSend).toHaveBeenCalledWith(
      job.data.tenantId,
      'log-9',
      'throttled',
    );
    expect(queue.enqueueWhatsappDlq).toHaveBeenCalled();
  });
});
