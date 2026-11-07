import { NotificationDeliveryService } from './notification-delivery.service';
import { DELIVERY_STATUS } from './notification.constants';
import { MessageStatusService } from '../conversations/message-status.service';

/**
 * IDM-13 - an out-of-order or duplicate delivery report must never undo a
 * confirmed delivery, nor fail the webhook job.
 */
describe('delivery-status regressions (IDM-13)', () => {
  describe('NotificationDeliveryService', () => {
    const build = () => {
      const scheduled = { update: jest.fn().mockResolvedValue({ affected: 1 }) };
      const logs = { update: jest.fn().mockResolvedValue({ affected: 1 }) };
      const service = new NotificationDeliveryService(
        scheduled as never,
        logs as never,
      );
      return { service, scheduled, logs };
    };

    it('a late FAILED never matches a notification that is already DELIVERED or READ', async () => {
      const { service, scheduled } = build();
      await service.recordDelivery('wamid.1', DELIVERY_STATUS.FAILED, {
        tenantId: 't1',
      });
      const where = scheduled.update.mock.calls[0][0];
      // TypeORM FindOperator Not(In([...])): the excluded states are on its value
      const excluded = JSON.stringify(where.delivery_status);
      expect(excluded).toContain(DELIVERY_STATUS.DELIVERED);
      expect(excluded).toContain(DELIVERY_STATUS.READ);
      expect(excluded).toContain(DELIVERY_STATUS.FAILED);
    });

    it('on the attempt log, FAILED may only replace "nothing yet" or ACCEPTED - never DELIVERED / READ', async () => {
      const { service, logs } = build();
      await service.recordDelivery('wamid.2', DELIVERY_STATUS.FAILED, {
        tenantId: 't1',
      });
      const states = logs.update.mock.calls
        .map((c) => JSON.stringify(c[0].delivery_status ?? null))
        .join(' ');
      expect(states).not.toContain(DELIVERY_STATUS.DELIVERED);
      expect(states).not.toContain(DELIVERY_STATUS.READ);
    });
  });

  describe('MessageStatusService.append', () => {
    it('a duplicate FAILED (unique violation) returns the existing row instead of throwing', async () => {
      const existing = { id: 's1', status: 'FAILED' };
      const statusLogs = {
        create: jest.fn((v) => v),
        save: jest.fn().mockRejectedValue(Object.assign(new Error('dup'), { code: '23505' })),
        findOne: jest.fn().mockResolvedValue(existing),
      };
      const service = new MessageStatusService(statusLogs as never, {} as never);
      await expect(service.append('t1', 'm1', 'FAILED')).resolves.toBe(existing);
    });

    it('other save errors still propagate', async () => {
      const statusLogs = {
        create: jest.fn((v) => v),
        save: jest.fn().mockRejectedValue(new Error('db down')),
        findOne: jest.fn(),
      };
      const service = new MessageStatusService(statusLogs as never, {} as never);
      await expect(service.append('t1', 'm1', 'FAILED')).rejects.toThrow('db down');
    });
  });
});
