import { AI_ADMIN_TOOLS } from './ai-admin-tools.constants';
import {
  AI_PUBLIC_BOOKING_TOOLS,
  AI_PUBLIC_TOOL,
} from './ai-public-booking-tools.constants';
import { AI_TOOLS } from './ai-tools.constants';
import {
  AI_WHATSAPP_BOOKING_TOOL,
  AI_WHATSAPP_BOOKING_TOOLS,
} from './ai-whatsapp-booking-tools.constants';
import {
  AiToolDispatchService,
  mergeToolRoutes,
} from './ai-tool-dispatch.service';
import type { AiToolRoute } from './ai-tool-handler.base';

/**
 * Audit P-04: the dispatcher runs a tool by looking its name up in one route
 * table (its own tools plus each handler's `routes()`), not a switch. This
 * pins that every tool the model can be offered has exactly one route, that
 * nothing is routed which is never offered, and which tools are recorded as
 * session-state steps (one attempt row per call, never a claimed key).
 */
describe('AI tool routes', () => {
  const stub = {} as never;
  const dispatcher = new (AiToolDispatchService as unknown as new (
    ...a: unknown[]
  ) => AiToolDispatchService)(...Array.from({ length: 19 }, () => stub));
  const routes = (dispatcher as unknown as { routes: Map<string, AiToolRoute> })
    .routes;

  const defined = [
    ...AI_TOOLS,
    ...AI_PUBLIC_BOOKING_TOOLS,
    ...AI_WHATSAPP_BOOKING_TOOLS,
    ...AI_ADMIN_TOOLS,
  ].map((t) => t.name);

  it('every defined tool has a route and every route is a defined tool', () => {
    expect([...routes.keys()].sort()).toEqual([...new Set(defined)].sort());
  });

  it('session-state steps are exactly the select/list public steps and the WhatsApp steps before confirm', () => {
    const session = [...routes]
      .filter(([, r]) => r.sessionState)
      .map(([n]) => n)
      .sort();
    const expected = [
      ...Object.values(AI_PUBLIC_TOOL).filter(
        (n) => n !== AI_PUBLIC_TOOL.BOOK_PUBLIC_APPOINTMENT,
      ),
      ...Object.values(AI_WHATSAPP_BOOKING_TOOL).filter(
        (n) => n !== AI_WHATSAPP_BOOKING_TOOL.CONFIRM,
      ),
    ].sort();
    expect(session).toEqual(expected);
  });

  it('a tool claimed by two route lists fails at startup', () => {
    const r: AiToolRoute = { run: async () => ({}) };
    expect(() => mergeToolRoutes([{ a: r }, { a: r }])).toThrow(
      'AI tool "a" has two routes',
    );
  });

  it('an unknown tool name gets the same answer as before', async () => {
    await expect(
      dispatcher.execute(
        { tenantId: 't', aiConversationId: 'c' },
        { id: '1', name: 'no_such_tool', arguments: '{}' },
      ),
    ).resolves.toEqual({
      success: false,
      error: 'Unknown tool "no_such_tool".',
    });
  });
});
