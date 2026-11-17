import { NotificationSchedulerService } from './notification-scheduler.service';
import { NOTIFICATION_STATUS } from './notification.constants';
import { ErrorCode } from '../../common/errors';
import { createMockRepository, MockRepository } from '../../../test/utils/mock-factories';

/**
 * TST-04 — what happens to a queued notification after it is scheduled: edit,
 * cancel, reschedule and the rule sweep, always inside one clinic, and always
 * keeping the delayed queue job in step with the row.
 */
const T = 'tenant-1';
const FUTURE = new Date(Date.now() + 3_600_000).toISOString();

describe('NotificationSchedulerService — lifecycle (TST-04)', () => {
  let service: NotificationSchedulerService;
  let scheduled: MockRepository;
  let templates: MockRepository;
  let appointments: MockRepository;
  let queue: {
    enqueueNotificationDispatch: jest.Mock;
    removeNotificationDispatch: jest.Mock;
  };

  const row = (over: Record<string, unknown> = {}) => ({
    id: 'n1',
    status: NOTIFICATION_STATUS.SCHEDULED,
    scheduled_at: new Date(FUTURE),
    tenant: { id: T },
    ...over,
  });

  beforeEach(() => {
    scheduled = createMockRepository();
    templates = createMockRepository();
    appointments = createMockRepository();
    queue = {
      enqueueNotificationDispatch: jest.fn().mockResolvedValue(undefined),
      removeNotificationDispatch: jest.fn().mockResolvedValue(undefined),
    };
    service = new NotificationSchedulerService(
      scheduled as never,
      templates as never,
      appointments as never,
      {} as never,
      queue as never,
      {} as never,
      {} as never,
    );
  });

  describe('tenant isolation', () => {
    it('findOne is scoped to the caller\'s clinic; another clinic\'s id is NOT_FOUND', async () => {
      scheduled.findOne.mockResolvedValueOnce(null);
      await expect(service.findOne(T, 'foreign-id')).rejects.toMatchObject({
        code: ErrorCode.NOT_FOUND,
      });
      expect(scheduled.findOne.mock.calls[0][0].where).toEqual({
        id: 'foreign-id',
        tenant: { id: T },
      });
    });

    it.each([
      ['update', () => service.update(T, 'x', { recipientId: 'r' } as never)],
      ['cancel', () => service.cancel(T, 'x')],
      ['reschedule', () => service.reschedule(T, 'x', { scheduledAt: FUTURE } as never)],
    ])('%s of another clinic\'s notification changes nothing and touches no queue job', async (_n, act) => {
      scheduled.findOne.mockResolvedValueOnce(null);
      await expect(act()).rejects.toMatchObject({ code: ErrorCode.NOT_FOUND });
      expect(scheduled.save).not.toHaveBeenCalled();
      expect(queue.removeNotificationDispatch).not.toHaveBeenCalled();
      expect(queue.enqueueNotificationDispatch).not.toHaveBeenCalled();
    });

    it('findAll always filters by tenant, whatever the caller asks for', async () => {
      await service.findAll(T, { page: 1, limit: 10, status: 'SENT', templateId: 'tpl' } as never);
      const where = scheduled.findAndCount.mock.calls[0][0].where;
      expect(where.tenant).toEqual({ id: T });
      expect(where.status).toBe('SENT');
      expect(where.template).toEqual({ id: 'tpl' });
    });

    it('linking a template or appointment from another clinic is refused (422) and saves nothing', async () => {
      scheduled.findOne.mockResolvedValue(row());
      templates.exists.mockResolvedValueOnce(false);
      await expect(
        service.update(T, 'n1', { templateId: 'foreign-tpl' } as never),
      ).rejects.toMatchObject({ code: ErrorCode.UNPROCESSABLE_ENTITY });
      expect(templates.exists.mock.calls[0][0].where).toEqual({
        id: 'foreign-tpl',
        tenant: { id: T },
      });

      appointments.exists.mockResolvedValueOnce(false);
      await expect(
        service.update(T, 'n1', { appointmentId: 'foreign-appt' } as never),
      ).rejects.toMatchObject({ code: ErrorCode.UNPROCESSABLE_ENTITY });
      expect(scheduled.save).not.toHaveBeenCalled();
    });
  });

  describe('update', () => {
    it.each([
      NOTIFICATION_STATUS.PROCESSING,
      NOTIFICATION_STATUS.SENT,
      NOTIFICATION_STATUS.CANCELLED,
    ])('refuses to edit a %s notification and queues nothing', async (status) => {
      scheduled.findOne.mockResolvedValue(row({ status }));
      await expect(
        service.update(T, 'n1', { scheduledAt: FUTURE } as never),
      ).rejects.toMatchObject({ code: ErrorCode.CONFLICT });
      expect(scheduled.save).not.toHaveBeenCalled();
      expect(queue.enqueueNotificationDispatch).not.toHaveBeenCalled();
    });

    it('moving the time replaces the delayed job (remove, then enqueue at the new time)', async () => {
      scheduled.findOne.mockResolvedValue(row());
      scheduled.save.mockImplementation(async (v: object) => v);
      const later = new Date(Date.now() + 7_200_000).toISOString();
      await service.update(T, 'n1', { scheduledAt: later } as never);
      expect(queue.removeNotificationDispatch).toHaveBeenCalledWith('n1');
      const [payload, opts] = queue.enqueueNotificationDispatch.mock.calls[0];
      expect(payload).toEqual({ tenantId: T, notificationId: 'n1' });
      expect(opts.delay).toBeGreaterThan(3_600_000);
      expect(
        queue.removeNotificationDispatch.mock.invocationCallOrder[0],
      ).toBeLessThan(queue.enqueueNotificationDispatch.mock.invocationCallOrder[0]);
    });

    it('editing only the recipient leaves the queue alone', async () => {
      scheduled.findOne.mockResolvedValue(row());
      scheduled.save.mockImplementation(async (v: object) => v);
      await service.update(T, 'n1', { recipientId: 'someone-else' } as never);
      expect(scheduled.save.mock.calls[0][0].recipient_id).toBe('someone-else');
      expect(queue.removeNotificationDispatch).not.toHaveBeenCalled();
      expect(queue.enqueueNotificationDispatch).not.toHaveBeenCalled();
    });

    it('never lets a client set the worker-owned status', async () => {
      scheduled.findOne.mockResolvedValue(row());
      scheduled.save.mockImplementation(async (v: object) => v);
      await service.update(T, 'n1', { status: 'SENT', recipientId: 'r' } as never);
      expect(scheduled.save.mock.calls[0][0].status).toBe(NOTIFICATION_STATUS.SCHEDULED);
    });
  });

  describe('cancel', () => {
    it.each([NOTIFICATION_STATUS.PENDING, NOTIFICATION_STATUS.SCHEDULED, NOTIFICATION_STATUS.FAILED])(
      'cancels a %s notification and removes its queued job',
      async (status) => {
        scheduled.findOne.mockResolvedValue(row({ status }));
        scheduled.save.mockImplementation(async (v: object) => v);
        const res = await service.cancel(T, 'n1');
        expect(res.status).toBe(NOTIFICATION_STATUS.CANCELLED);
        expect(queue.removeNotificationDispatch).toHaveBeenCalledWith('n1');
      },
    );

    it.each([NOTIFICATION_STATUS.PROCESSING, NOTIFICATION_STATUS.SENT, NOTIFICATION_STATUS.CANCELLED])(
      'refuses to cancel a %s notification (409) and leaves its job',
      async (status) => {
        scheduled.findOne.mockResolvedValue(row({ status }));
        await expect(service.cancel(T, 'n1')).rejects.toMatchObject({ code: ErrorCode.CONFLICT });
        expect(scheduled.save).not.toHaveBeenCalled();
        expect(queue.removeNotificationDispatch).not.toHaveBeenCalled();
      },
    );
  });

  describe('reschedule', () => {
    it('moves a failed notification back to SCHEDULED at the new time with a fresh job', async () => {
      scheduled.findOne.mockResolvedValue(row({ status: NOTIFICATION_STATUS.FAILED }));
      scheduled.save.mockImplementation(async (v: object) => v);
      const res = await service.reschedule(T, 'n1', { scheduledAt: FUTURE } as never);
      expect(res.status).toBe(NOTIFICATION_STATUS.SCHEDULED);
      expect(res.scheduled_at.toISOString()).toBe(FUTURE);
      expect(queue.removeNotificationDispatch).toHaveBeenCalledWith('n1');
      expect(queue.enqueueNotificationDispatch).toHaveBeenCalledTimes(1);
    });

    it.each([
      NOTIFICATION_STATUS.SENT,
      NOTIFICATION_STATUS.PROCESSING,
      NOTIFICATION_STATUS.SEND_UNCERTAIN,
    ])('refuses to reschedule a %s notification (a resend needs the audited retry)', async (status) => {
      scheduled.findOne.mockResolvedValue(row({ status }));
      await expect(
        service.reschedule(T, 'n1', { scheduledAt: FUTURE } as never),
      ).rejects.toMatchObject({ code: ErrorCode.CONFLICT });
      expect(queue.enqueueNotificationDispatch).not.toHaveBeenCalled();
    });

    it('a time already in the past is enqueued with zero delay, never a negative one', async () => {
      scheduled.findOne.mockResolvedValue(row());
      scheduled.save.mockImplementation(async (v: object) => v);
      await service.reschedule(T, 'n1', { scheduledAt: '2020-01-01T00:00:00.000Z' } as never);
      expect(queue.enqueueNotificationDispatch.mock.calls[0][1]).toEqual({ delay: 0 });
    });
  });

  describe('cancelRuleRows', () => {
    it('cancels only not-yet-sending rows of this clinic and removes each job', async () => {
      scheduled.find.mockResolvedValueOnce([{ id: 'a' }, { id: 'b' }]);
      const n = await service.cancelRuleRows(T, 'rule:r1:before:appt-1:%', 'appt-1');
      expect(n).toBe(2);
      const where = scheduled.find.mock.calls[0][0].where;
      expect(where.tenant).toEqual({ id: T });
      expect(where.appointment).toEqual({ id: 'appt-1' });
      // PROCESSING / SENT are not in the selection, and the UPDATE re-checks it.
      expect(JSON.stringify(where.status)).not.toMatch(/PROCESSING|SENT/);
      expect(scheduled.update).toHaveBeenCalledTimes(2);
      expect(scheduled.update.mock.calls[0][1]).toMatchObject({
        status: NOTIFICATION_STATUS.CANCELLED,
        skip_reason: 'APPOINTMENT_CHANGED',
      });
      expect(queue.removeNotificationDispatch).toHaveBeenCalledWith('a');
      expect(queue.removeNotificationDispatch).toHaveBeenCalledWith('b');
    });

    it('does nothing when no row matches', async () => {
      scheduled.find.mockResolvedValueOnce([]);
      await expect(service.cancelRuleRows(T, 'rule:x:%')).resolves.toBe(0);
      expect(scheduled.update).not.toHaveBeenCalled();
    });
  });
});
