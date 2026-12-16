import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { interpretTemplateSend } from './whatsapp-send-outcome';

/** Audit 6.4: one meaning of a template send's result for every outbound caller. */
describe('interpretTemplateSend', () => {
  it('SENT needs Meta’s message id', () => {
    expect(
      interpretTemplateSend({
        status: 'SENT',
        providerMessageId: 'wamid.1',
        logId: 'l1',
      }),
    ).toEqual({ kind: 'SENT', providerMessageId: 'wamid.1', logId: 'l1' });
  });

  it('SENT without an id is uncertain, never resent (the seam does not produce it)', () => {
    expect(interpretTemplateSend({ status: 'SENT' })).toMatchObject({
      kind: 'UNCERTAIN',
    });
  });

  it('a claim another attempt holds is a duplicate', () => {
    expect(
      interpretTemplateSend({
        status: 'SENDING',
        duplicate: true,
        logId: 'l1',
      }),
    ).toEqual({ kind: 'DUPLICATE', logId: 'l1' });
  });

  it('an ambiguous failure is uncertain, with the provider text', () => {
    expect(
      interpretTemplateSend({
        status: 'FAILED',
        ambiguous: true,
        error: 'timeout',
      }),
    ).toEqual({ kind: 'UNCERTAIN', error: 'timeout', logId: undefined });
  });

  it.each([
    [131026, 'permanent'],
    [130429, 'transient'],
    [999999, 'transient'],
  ])('a refusal with Meta code %s is %s', (code, retry) => {
    expect(
      interpretTemplateSend({ status: 'FAILED', errorCode: code, error: 'x' }),
    ).toEqual({
      kind: 'FAILED',
      error: 'x',
      metaCode: code,
      retry,
      logId: undefined,
    });
  });

  it('a refusal without a code leaves the retry decision to the caller', () => {
    expect(
      interpretTemplateSend({ status: 'FAILED', error: 'x' }),
    ).toMatchObject({
      kind: 'FAILED',
      retry: 'unknown',
    });
    expect(interpretTemplateSend(undefined)).toMatchObject({
      kind: 'FAILED',
      retry: 'unknown',
    });
  });

  it('every outbound template caller reads the result through it', () => {
    const src = (p: string) => readFileSync(join(__dirname, '..', p), 'utf8');
    // The workflow's free-text SESSION send has its own result shape
    // ({ success }) and is not a template send: only its template path counts.
    const between = (text: string, from: string, to: string) =>
      text.slice(text.indexOf(from), text.indexOf(to));
    const workflow = src('workflow/workflow-action.executor.ts');
    const callers: Record<string, string> = {
      notifications: src('notifications/notification-dispatch.service.ts'),
      workflowTemplate: between(
        workflow,
        'private async whatsappTemplate_(',
        'private async whatsappText_(',
      ),
      campaigns: src(
        'campaigns/delivery/whatsapp-campaign-delivery.provider.ts',
      ),
    };
    expect(callers.workflowTemplate.length).toBeGreaterThan(100);
    for (const [p, text] of Object.entries(callers)) {
      expect({ p, uses: text.includes('interpretTemplateSend(') }).toEqual({
        p,
        uses: true,
      });
      // No private re-reading of the raw fields.
      expect({
        p,
        raw: /\b(res|result)\??\.(ambiguous|errorCode|duplicate)\b/.test(text),
      }).toEqual({
        p,
        raw: false,
      });
    }
  });
});
