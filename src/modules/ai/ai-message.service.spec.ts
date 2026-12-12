import type { Repository } from 'typeorm';

import { AiMessageService } from './ai-message.service';
import type { AiMessage } from '../../entities/AI Agent/AiMessage';
import type { AiConversation } from '../../entities/AI Agent/AiConversation';

/**
 * `latestAssistantReply` backs `ai:join`'s recovery of an answer saved while the
 * visitor's socket was down (production 2026-12-12). It must only ever hand back
 * the MODEL's answer, read in the caller's own tenant.
 */
describe('AiMessageService.latestAssistantReply', () => {
  const T = 'tenant-1';
  const CONV = 'conv-1';
  const at = new Date('2026-12-12T09:00:00.000Z');

  function build(row: Partial<AiMessage> | null) {
    const messages = { findOne: jest.fn().mockResolvedValue(row) };
    const service = new AiMessageService(
      messages as unknown as Repository<AiMessage>,
      {} as unknown as Repository<AiConversation>,
    );
    return { service, messages };
  }

  it("returns the model's answer when it is the newest message", async () => {
    const { service } = build({ role: 'assistant', content: 'أهلاً، كيف أساعدك؟', created_at: at });
    await expect(service.latestAssistantReply(T, CONV)).resolves.toEqual({
      content: 'أهلاً، كيف أساعدك؟',
      at: at.toISOString(),
    });
  });

  it('returns null while the turn is still running (newest message is the user’s)', async () => {
    const { service } = build({ role: 'user', content: 'hello', created_at: at });
    await expect(service.latestAssistantReply(T, CONV)).resolves.toBeNull();
  });

  it("returns null for a human agent's handover reply — that reaches the visitor as ai:agent:message", async () => {
    const { service } = build({ role: 'assistant', content: 'Agent here', agent_user_id: 'u-9', created_at: at });
    await expect(service.latestAssistantReply(T, CONV)).resolves.toBeNull();
  });

  it('returns null for an empty conversation', async () => {
    const { service } = build(null);
    await expect(service.latestAssistantReply(T, CONV)).resolves.toBeNull();
  });

  it('reads only the newest row, scoped to the caller’s tenant and conversation', async () => {
    const { service, messages } = build(null);
    await service.latestAssistantReply(T, CONV);
    expect(messages.findOne).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { tenant: { id: T }, ai_conversation_id: CONV },
        order: { created_at: 'DESC' },
      }),
    );
  });
});
