import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';

/**
 * `WhatsappMessagingService.sendSession` is the free-form send. It only ever sees a
 * phone number, never a customer, so it CANNOT enforce a patient's opt-out itself —
 * the CALLER has to. This test pins who calls it and under which policy, so a new
 * caller cannot appear without someone deciding that question (the workflow action
 * once sent to opted-out patients because nobody had).
 *
 *  - 'reply'    : answers a message the patient just sent (AI bot, staff inbox).
 *                 Conversational, inside the service window: an opt-out from
 *                 marketing does not silence a reply to their own question.
 *  - 'initiated': the business starts the conversation, so it must check consent.
 */
const SRC = join(__dirname, '..', '..');

const POLICY: Record<
  string,
  { kind: 'reply' | 'initiated'; mustContain?: string }
> = {
  'modules/whatsapp/whatsapp-inbound-ai.service.ts': { kind: 'reply' },
  // The clinic's after-hours text answers the message the patient just sent
  // (settings audit 2026-12-11, T-02) — a reply inside the service window.
  'modules/whatsapp/whatsapp-after-hours-reply.service.ts': { kind: 'reply' },
  'modules/ai-realtime/agent-whatsapp-dispatcher.service.ts': { kind: 'reply' },
  'modules/workflow/workflow-action.executor.ts': {
    kind: 'initiated',
    mustContain: 'optedOutAt',
  },
};

const CALL = /\b(?:messaging|whatsappMessaging)\s*\.\s*sendSession\s*\(/;

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) walk(full, out);
    else if (name.endsWith('.ts') && !name.endsWith('.spec.ts')) out.push(full);
  }
  return out;
}

describe('sendSession callers carry an explicit opt-out policy', () => {
  const callers = walk(SRC)
    .filter((f) => CALL.test(readFileSync(f, 'utf8')))
    .map((f) => relative(SRC, f).split(sep).join('/'))
    .sort();

  it('every caller is on the reviewed list, and every listed caller still exists', () => {
    expect(callers).toEqual(Object.keys(POLICY).sort());
  });

  it('only WhatsappExecutionService calls the unmetered template send', () => {
    // `sendAdmittedTemplate` neither checks entitlement nor meters: the caller
    // must have admitted the send already. Only the execution service does.
    const ADMITTED = /\.\s*sendAdmittedTemplate\s*\(/;
    const templateCallers = walk(SRC)
      .filter((f) => ADMITTED.test(readFileSync(f, 'utf8')))
      .map((f) => relative(SRC, f).split(sep).join('/'))
      .sort();
    expect(templateCallers).toEqual([
      'modules/whatsapp/whatsapp-execution.service.ts',
    ]);
  });

  it.each(Object.entries(POLICY).filter(([, p]) => p.kind === 'initiated'))(
    'business-initiated caller %p checks the patient opt-out',
    (file, policy) => {
      const text = readFileSync(join(SRC, file), 'utf8');
      expect(text).toContain(policy.mustContain);
    },
  );
});
