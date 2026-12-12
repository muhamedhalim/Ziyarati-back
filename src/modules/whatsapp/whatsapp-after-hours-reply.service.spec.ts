import { WhatsappAfterHoursReplyService } from './whatsapp-after-hours-reply.service';
import { AI_POLICY_REASON } from './whatsapp-ai-policy.constants';

/**
 * Settings audit 2026-12-11 (T-02 / owner decision D-1) — the optional
 * after-hours reply: only in WORKING_HOURS mode, only with a text, once per
 * conversation per closed period, race-safe, and never past a stronger rule.
 */
describe('WhatsappAfterHoursReplyService', () => {
  const NOW = new Date('2026-01-04T22:00:00+03:00');
  const TEXT = 'We are closed. We open at 9:00.';

  const build = (
    over: {
      settings?: Record<string, unknown> | null;
      conversation?: Record<string, unknown> | null;
      reopened?: boolean | null;
      claimed?: number;
      again?: { allowed: boolean; reason?: string };
      sent?: { success: boolean; providerMessageId?: string; error?: string };
    } = {},
  ) => {
    const updates: Array<{ set: unknown; wheres: unknown[] }> = [];
    const makeQb = () => {
      const entry = { set: undefined as unknown, wheres: [] as unknown[] };
      updates.push(entry);
      const qb = {
        update: () => qb,
        set: (v: unknown) => ((entry.set = v), qb),
        where: (...a: unknown[]) => (entry.wheres.push(a), qb),
        andWhere: (...a: unknown[]) => (entry.wheres.push(a), qb),
        execute: jest.fn().mockResolvedValue({
          affected: updates.length === 1 ? (over.claimed ?? 1) : 1,
        }),
      };
      return qb;
    };
    const tenantSettings = {
      findOne: jest.fn().mockResolvedValue(
        over.settings === undefined
          ? {
              id: 's',
              ai_schedule_mode: 'WORKING_HOURS',
              ai_after_hours_message: TEXT,
            }
          : over.settings,
      ),
    };
    const conversations = {
      findOne: jest.fn().mockResolvedValue(
        over.conversation === undefined
          ? {
              id: 'c1',
              ai_after_hours_replied_at: null,
              branch: { id: 'b1' },
            }
          : over.conversation,
      ),
      createQueryBuilder: jest.fn(() => makeQb()),
    };
    const hours = {
      wasOpenBetween: jest.fn().mockResolvedValue(over.reopened ?? true),
    };
    const policy = {
      evaluate: jest.fn().mockResolvedValue(
        over.again ?? {
          allowed: false,
          reason: AI_POLICY_REASON.OUTSIDE_ALLOWED_HOURS,
        },
      ),
    };
    const router = {
      resolveForSend: jest.fn().mockResolvedValue({
        id: 'acc-1',
        phoneNumberId: 'pn',
        mode: 'CUSTOM',
      }),
    };
    const messaging = {
      sendSession: jest
        .fn()
        .mockResolvedValue(
          over.sent ?? { success: true, providerMessageId: 'wamid.1' },
        ),
    };
    const conversationExecution = {
      recordChannelMessageOnce: jest.fn().mockResolvedValue({ created: true }),
    };
    const svc = new WhatsappAfterHoursReplyService(
      tenantSettings as never,
      conversations as never,
      hours as never,
      policy as never,
      router as never,
      messaging as never,
      conversationExecution as never,
    );
    return {
      svc,
      tenantSettings,
      conversations,
      hours,
      policy,
      router,
      messaging,
      conversationExecution,
      updates,
    };
  };

  const input = {
    conversationId: 'c1',
    to: '966500000000',
    accountId: 'acc-1',
    subject: { conversationId: 'c1', customerId: 'cu1' },
  };

  it('sends the clinic text from the receiving number, claims the conversation, and mirrors it for staff', async () => {
    const f = build();
    expect(await f.svc.maybeReply('t1', input, NOW)).toBe(true);
    expect(f.messaging.sendSession).toHaveBeenCalledWith(
      expect.objectContaining({
        tenantId: 't1',
        accountId: 'acc-1',
        to: input.to,
        text: TEXT,
      }),
    );
    expect(f.updates[0].set).toEqual({ ai_after_hours_replied_at: NOW });
    expect(f.updates[0].wheres).toContainEqual([
      'ai_after_hours_replied_at IS NULL',
    ]);
    expect(
      f.conversationExecution.recordChannelMessageOnce,
    ).toHaveBeenCalledWith('t1', 'c1', 'BOT', TEXT, undefined, {
      waMessageId: 'wamid.1',
    });
  });

  it('reads settings and the conversation tenant-scoped', async () => {
    const f = build();
    await f.svc.maybeReply('t1', input, NOW);
    expect(f.tenantSettings.findOne).toHaveBeenCalledWith(
      expect.objectContaining({ where: { tenant: { id: 't1' } } }),
    );
    expect(f.conversations.findOne).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: 'c1', tenant: { id: 't1' } } }),
    );
  });

  it.each([
    [
      'no text saved',
      { ai_schedule_mode: 'WORKING_HOURS', ai_after_hours_message: null },
    ],
    [
      'a blank text',
      { ai_schedule_mode: 'WORKING_HOURS', ai_after_hours_message: '   ' },
    ],
    [
      'OUTSIDE_WORKING_HOURS mode (staff are there)',
      {
        ai_schedule_mode: 'OUTSIDE_WORKING_HOURS',
        ai_after_hours_message: TEXT,
      },
    ],
    ['no settings row', null],
  ])('sends nothing with %s', async (_label, settings) => {
    const f = build({ settings: settings as Record<string, unknown> | null });
    expect(await f.svc.maybeReply('t1', input, NOW)).toBe(false);
    expect(f.messaging.sendSession).not.toHaveBeenCalled();
  });

  it('sends nothing without a timeline thread', async () => {
    const f = build();
    expect(
      await f.svc.maybeReply('t1', { ...input, conversationId: null }, NOW),
    ).toBe(false);
    expect(f.tenantSettings.findOne).not.toHaveBeenCalled();
  });

  it('stays quiet in the SAME closed period as the last reply', async () => {
    const prev = new Date('2026-01-04T21:00:00+03:00');
    const f = build({
      conversation: {
        id: 'c1',
        ai_after_hours_replied_at: prev,
        branch: { id: 'b1' },
      },
      reopened: false,
    });
    expect(await f.svc.maybeReply('t1', input, NOW)).toBe(false);
    expect(f.hours.wasOpenBetween).toHaveBeenCalledWith('t1', 'b1', prev, NOW);
    expect(f.messaging.sendSession).not.toHaveBeenCalled();
  });

  it('replies again once the clinic has opened since the last reply, claiming against the previous stamp', async () => {
    const prev = new Date('2026-01-03T22:00:00+03:00');
    const f = build({
      conversation: {
        id: 'c1',
        ai_after_hours_replied_at: prev,
        whatsapp_account: { branch: { id: 'b2' } },
      },
      reopened: true,
    });
    expect(await f.svc.maybeReply('t1', input, NOW)).toBe(true);
    expect(f.hours.wasOpenBetween).toHaveBeenCalledWith('t1', 'b2', prev, NOW);
    expect(f.updates[0].wheres).toContainEqual([
      'ai_after_hours_replied_at = :previous',
      { previous: prev },
    ]);
  });

  it('a lost claim (another message or a retry already replied) sends nothing', async () => {
    const f = build({ claimed: 0 });
    expect(await f.svc.maybeReply('t1', input, NOW)).toBe(false);
    expect(f.messaging.sendSession).not.toHaveBeenCalled();
  });

  it('a stronger rule that landed meanwhile (a person took the chat) wins: nothing sent, claim released', async () => {
    const f = build({
      again: { allowed: false, reason: AI_POLICY_REASON.HUMAN_TAKEOVER },
    });
    expect(await f.svc.maybeReply('t1', input, NOW)).toBe(false);
    expect(f.messaging.sendSession).not.toHaveBeenCalled();
    expect(f.updates[1].set).toEqual({ ai_after_hours_replied_at: null });
  });

  it('a failed send releases the claim so the next message can try again', async () => {
    const f = build({ sent: { success: false, error: 'boom' } });
    expect(await f.svc.maybeReply('t1', input, NOW)).toBe(false);
    expect(f.updates[1].set).toEqual({ ai_after_hours_replied_at: null });
    expect(f.updates[1].wheres).toContainEqual([
      'ai_after_hours_replied_at = :claimedAt',
      { claimedAt: NOW },
    ]);
  });

  it('never throws', async () => {
    const f = build();
    f.tenantSettings.findOne.mockRejectedValue(new Error('db'));
    await expect(f.svc.maybeReply('t1', input, NOW)).resolves.toBe(false);
  });
});
