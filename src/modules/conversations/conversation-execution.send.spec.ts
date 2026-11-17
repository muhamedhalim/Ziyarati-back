import { DataSource } from 'typeorm';

import { ConversationExecutionService } from './conversation-execution.service';
import { MessageStatusService } from './message-status.service';
import { ErrorCode } from '../../common/errors';
import { Conversation } from '../../entities/Conversations/Conversation';
import { Message } from '../../entities/Conversations/Message';
import {
  MESSAGE_STATUS,
  MESSAGE_TYPE,
  SENDER_TYPE,
} from './conversation.constants';

const TENANT = 't1';
const USER = 'u1';

/**
 * TST-06 — the message write path (`sendMessage` / `sendBulk`) had one test in the whole
 * service spec. These pin: content validation, the tenant-scoped conversation lookup inside the
 * transaction, who is recorded as the sender, the atomic SENT status + ordering bump, and that a
 * bulk broadcast reports each conversation's outcome without leaking internal errors.
 */
describe('ConversationExecutionService send path (TST-06)', () => {
  let service: ConversationExecutionService;
  let convRepo: { findOne: jest.Mock; save: jest.Mock };
  let msgRepo: { create: jest.Mock; save: jest.Mock };
  let status: { append: jest.Mock };
  let manager: { getRepository: jest.Mock };

  beforeEach(() => {
    convRepo = {
      findOne: jest.fn().mockResolvedValue({ id: 'c1', last_message_at: null }),
      save: jest.fn().mockImplementation(async (c) => c),
    };
    msgRepo = {
      create: jest.fn().mockImplementation((v) => v),
      save: jest.fn().mockImplementation(async (m) => ({ ...m, id: 'm1' })),
    };
    status = { append: jest.fn().mockResolvedValue(undefined) };
    manager = {
      getRepository: jest.fn((entity) =>
        entity === Conversation ? convRepo : entity === Message ? msgRepo : {},
      ),
    };
    const dataSource = {
      transaction: jest.fn(async (fn: (m: unknown) => unknown) => fn(manager)),
    } as unknown as DataSource;
    service = new ConversationExecutionService(
      {} as never,
      {} as never,
      status as unknown as MessageStatusService,
      dataSource,
    );
    jest
      .spyOn(service as unknown as { reload: () => Promise<unknown> }, 'reload')
      .mockImplementation(async () => ({ id: 'm1' }));
  });

  afterEach(() => jest.restoreAllMocks());

  describe('sendMessage', () => {
    it.each([undefined, '', '   '])(
      'refuses a text message with no content (%p) before touching the database',
      async (content) => {
        await expect(
          service.sendMessage(TENANT, USER, 'c1', { content } as never),
        ).rejects.toMatchObject({ code: ErrorCode.BAD_REQUEST });
        expect(convRepo.findOne).not.toHaveBeenCalled();
        expect(msgRepo.save).not.toHaveBeenCalled();
      },
    );

    it('looks the conversation up by tenant AND id, so another clinic’s conversation is a 404', async () => {
      convRepo.findOne.mockResolvedValueOnce(null);
      await expect(
        service.sendMessage(TENANT, USER, 'c-other', {
          content: 'hi',
        } as never),
      ).rejects.toMatchObject({ code: ErrorCode.NOT_FOUND });
      expect(convRepo.findOne).toHaveBeenCalledWith({
        where: { id: 'c-other', tenant: { id: TENANT } },
      });
      expect(msgRepo.save).not.toHaveBeenCalled();
      expect(status.append).not.toHaveBeenCalled();
    });

    it('stamps the tenant, records the agent as sender, appends SENT in the same transaction and bumps the conversation', async () => {
      const before = Date.now();
      await service.sendMessage(
        TENANT,
        USER,
        'c1',
        { content: 'hello' } as never,
        { clientKey: 'k-1' },
      );
      const created = msgRepo.create.mock.calls[0][0];
      expect(created).toMatchObject({
        tenant: { id: TENANT },
        conversation: { id: 'c1' },
        sender_type: SENDER_TYPE.AGENT,
        sender_user: { id: USER },
        content: 'hello',
        message_type: MESSAGE_TYPE.TEXT,
        client_key: 'k-1',
      });
      expect(status.append).toHaveBeenCalledWith(
        TENANT,
        'm1',
        MESSAGE_STATUS.SENT,
        manager,
      );
      const bumped = convRepo.save.mock.calls[0][0];
      expect(bumped.last_message_at.getTime()).toBeGreaterThanOrEqual(before);
    });

    it('does not attribute a non-agent message to the calling user', async () => {
      await service.sendMessage(TENANT, USER, 'c1', {
        content: 'auto reply',
        senderType: SENDER_TYPE.BOT,
      } as never);
      expect(msgRepo.create.mock.calls[0][0].sender_user).toBeUndefined();
    });

    it('does not fabricate a client key when the caller sent none', async () => {
      await service.sendMessage(TENANT, USER, 'c1', { content: 'x' } as never);
      expect(msgRepo.create.mock.calls[0][0].client_key).toBeNull();
    });

    it('a failed SENT log fails the whole send — no message is returned', async () => {
      status.append.mockRejectedValueOnce(new Error('db down'));
      await expect(
        service.sendMessage(TENANT, USER, 'c1', { content: 'x' } as never),
      ).rejects.toThrow('db down');
      expect(convRepo.save).not.toHaveBeenCalled();
    });
  });

  describe('sendBulk', () => {
    it('reports each conversation separately, counting sent and failed', async () => {
      convRepo.findOne
        .mockResolvedValueOnce({ id: 'c1' })
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce({ id: 'c3' });
      const out = await service.sendBulk(TENANT, USER, {
        conversationIds: ['c1', 'c2', 'c3'],
        content: 'reminder',
      } as never);
      expect(out).toMatchObject({ requested: 3, sent: 2, failed: 1 });
      expect(out.results.map((r) => r.success)).toEqual([true, false, true]);
      expect(out.results[1]).toMatchObject({
        conversationId: 'c2',
        error: 'Conversation not found',
      });
    });

    it('does not leak an unexpected error’s text to the caller', async () => {
      status.append.mockRejectedValueOnce(
        new Error('connect ECONNREFUSED 10.0.0.5:5432'),
      );
      const out = await service.sendBulk(TENANT, USER, {
        conversationIds: ['c1'],
        content: 'x',
      } as never);
      expect(out.failed).toBe(1);
      expect(out.results[0].error).toBe('send failed');
      expect(JSON.stringify(out)).not.toContain('ECONNREFUSED');
    });

    it('keeps going after a failure and passes the same tenant and user to every send', async () => {
      const spy = jest.spyOn(service, 'sendMessage');
      await service.sendBulk(TENANT, USER, {
        conversationIds: ['c1', 'c2'],
        content: 'x',
      } as never);
      expect(spy.mock.calls.map((c) => [c[0], c[1], c[2]])).toEqual([
        [TENANT, USER, 'c1'],
        [TENANT, USER, 'c2'],
      ]);
    });
  });
});
