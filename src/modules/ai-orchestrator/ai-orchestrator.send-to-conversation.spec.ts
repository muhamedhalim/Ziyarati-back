import { ConfigService } from '@nestjs/config';
import { AppError, ErrorCode } from '../../common/errors';
import { AiOrchestratorService } from './ai-orchestrator.service';

/**
 * Architecture audit X-01: `POST /ai/conversations/:id/messages` and the
 * `ai.execute` job used to call `AiExecutionService.sendMessage` directly,
 * skipping the orchestrator. They now go through `sendToConversation`, which
 * applies the resumed-conversation gates and returns the engine's own result.
 */
describe('AiOrchestratorService.sendToConversation (X-01)', () => {
  const engineResult = (content: string) => ({
    message: { id: 'm1', role: 'assistant', content, created_at: new Date() },
    usage: { promptTokens: 1, completionTokens: 2, totalTokens: 3 },
    retrievedChunks: 0,
    fallback: false,
    lastTool: undefined,
  });

  function setup(
    opts: {
      channel?: string;
      principal?: Record<string, unknown> | null;
      reply?: string;
      assertAccess?: jest.Mock;
    } = {},
  ) {
    const conv = {
      id: 'conv-1',
      status: 'ACTIVE',
      channel: opts.channel ?? 'DASHBOARD',
    };
    const execution = {
      sendMessage: jest
        .fn()
        .mockResolvedValue(engineResult(opts.reply ?? 'Your visit is at 10.')),
    };
    const sessions = {
      touchChannel: jest.fn(),
      patch: jest.fn(),
      patchFromClient: jest.fn(),
      setAgent: jest.fn(),
    };
    const access = {
      assertAccess: opts.assertAccess ?? jest.fn().mockResolvedValue(conv),
    };
    const handovers = { requestForCustomer: jest.fn() };
    const conversations = {
      findOne: jest.fn().mockResolvedValue(conv),
      start: jest.fn(),
    };
    const principal =
      opts.principal === undefined
        ? { id: 'u1', guest: false }
        : opts.principal;
    const service = new AiOrchestratorService(
      conversations as any,
      execution as any,
      sessions as any,
      { route: jest.fn() } as any,
      { recall: jest.fn() } as any,
      new ConfigService({}),
      { getUser: jest.fn().mockReturnValue(principal) } as any,
      access as any,
      handovers as any,
    );
    return { service, execution, sessions, access, handovers, principal };
  }

  const dto = { content: 'hello', idempotencyKey: 'k-1' };

  it('runs the engine as a REST turn and returns its result unchanged (same response contract)', async () => {
    const { service, execution } = setup();
    const out = await service.sendToConversation('t1', 'conv-1', dto as never);
    expect(execution.sendMessage).toHaveBeenCalledWith(
      't1',
      'conv-1',
      dto,
      'REST',
    );
    expect(out).toBe(await execution.sendMessage.mock.results[0].value);
  });

  it('checks access with the caller principal before anything runs', async () => {
    const denied = jest
      .fn()
      .mockRejectedValue(new AppError(ErrorCode.NOT_FOUND, {}));
    const { service, execution, principal } = setup({ assertAccess: denied });
    await expect(
      service.sendToConversation('t1', 'conv-1', dto as never),
    ).rejects.toMatchObject({ code: ErrorCode.NOT_FOUND });
    expect(denied).toHaveBeenCalledWith('t1', 'conv-1', principal);
    expect(execution.sendMessage).not.toHaveBeenCalled();
  });

  it('refuses a WhatsApp conversation to an HTTP caller (F-13), before the engine runs', async () => {
    const { service, execution } = setup({ channel: 'WHATSAPP' });
    await expect(
      service.sendToConversation('t1', 'conv-1', dto as never),
    ).rejects.toMatchObject({ code: ErrorCode.FORBIDDEN });
    expect(execution.sendMessage).not.toHaveBeenCalled();
  });

  it('a server-enqueued job is trusted like the bridge and keeps its BACKGROUND_JOB transport', async () => {
    const { service, execution } = setup({ channel: 'WHATSAPP' });
    await service.sendToConversation(
      't1',
      'conv-1',
      dto as never,
      'BACKGROUND_JOB',
    );
    expect(execution.sendMessage).toHaveBeenCalledWith(
      't1',
      'conv-1',
      dto,
      'BACKGROUND_JOB',
    );
  });

  it('never re-stamps the channel, session or agent of the conversation', async () => {
    const { service, sessions } = setup();
    await service.sendToConversation('t1', 'conv-1', dto as never);
    expect(sessions.touchChannel).not.toHaveBeenCalled();
    expect(sessions.patch).not.toHaveBeenCalled();
    expect(sessions.patchFromClient).not.toHaveBeenCalled();
    expect(sessions.setAgent).not.toHaveBeenCalled();
  });

  it('applies the promised-contact escalation like every other orchestrated turn', async () => {
    const { service, handovers } = setup({
      reply: 'A member of the clinic team will contact you shortly.',
    });
    await service.sendToConversation('t1', 'conv-1', dto as never);
    expect(handovers.requestForCustomer).toHaveBeenCalledWith(
      't1',
      expect.anything(),
      expect.objectContaining({ aiConversationId: 'conv-1' }),
    );
  });

  it('an ordinary reply escalates nothing', async () => {
    const { service, handovers } = setup();
    await service.sendToConversation('t1', 'conv-1', dto as never);
    expect(handovers.requestForCustomer).not.toHaveBeenCalled();
  });
});
