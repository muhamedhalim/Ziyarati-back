import {
  VisitFeedbackService,
  classifyFeedbackAnswer,
} from './visit-feedback.service';
import type { MetaWebhookMessage } from './webhooks/whatsapp-webhook.types';

/**
 * Gap 8 (WhatsApp journey audit) — a quick-reply tap on a post-visit review
 * request becomes private visit feedback. Recognised only through Meta's
 * `context.id` pointing at a review-request message WE sent to THIS patient.
 */
const TENANT = 'tenant-1';
const CUSTOMER = 'cust-1';

const SENT = {
  id: 'sched-1',
  provider_ref: 'wamid-review-request',
  recipient_type: 'CUSTOMER',
  recipient_id: CUSTOMER,
  template: { id: 'tmpl-1', type: 'review_request' },
  appointment: { id: 'appt-1' },
};

const tap = (over: Partial<MetaWebhookMessage> = {}): MetaWebhookMessage => ({
  id: 'wamid-tap-1',
  from: '966500000000',
  type: 'button',
  button: { text: 'Excellent', payload: 'Excellent' },
  context: { from: '15550000000', id: 'wamid-review-request' },
  ...over,
});

function build(sent: unknown = SENT) {
  const scheduled = { findOne: jest.fn().mockResolvedValue(sent) };
  const feedback = { upsert: jest.fn().mockResolvedValue(undefined) };
  const service = new VisitFeedbackService(
    scheduled as never,
    feedback as never,
  );
  return { service, scheduled, feedback };
}

describe('classifyFeedbackAnswer', () => {
  it.each([
    ['Excellent', 'EXCELLENT'],
    ['  good ', 'GOOD'],
    ['Needs  improvement', 'NEEDS_IMPROVEMENT'],
    ['ممتازة', 'EXCELLENT'],
    ['جيدة', 'GOOD'],
    ['تحتاج إلى تحسين', 'NEEDS_IMPROVEMENT'],
    ['Call me back', 'OTHER'],
  ])('%s -> %s', (text, answer) => {
    expect(classifyFeedbackAnswer(text)).toBe(answer);
  });
});

describe('VisitFeedbackService.recordIfFeedbackReply', () => {
  it("records the tapped answer against the review request's appointment", async () => {
    const { service, scheduled, feedback } = build();

    await expect(
      service.recordIfFeedbackReply(TENANT, tap(), CUSTOMER),
    ).resolves.toBe(true);

    // Looked up by the replied-to wamid, inside the tenant.
    expect(scheduled.findOne).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          provider_ref: 'wamid-review-request',
          tenant: { id: TENANT },
        },
      }),
    );
    expect(feedback.upsert).toHaveBeenCalledWith(
      {
        tenant_id: TENANT,
        appointment_id: 'appt-1',
        customer_id: CUSTOMER,
        scheduled_notification_id: 'sched-1',
        answer: 'EXCELLENT',
        answer_text: 'Excellent',
        wa_message_id: 'wamid-tap-1',
      },
      { conflictPaths: ['tenant_id', 'appointment_id'] },
    );
  });

  it("keeps a clinic template's own button text as OTHER", async () => {
    const { service, feedback } = build();

    await service.recordIfFeedbackReply(
      TENANT,
      tap({ button: { text: 'Call me' } }),
      CUSTOMER,
    );

    expect(feedback.upsert).toHaveBeenCalledWith(
      expect.objectContaining({ answer: 'OTHER', answer_text: 'Call me' }),
      expect.anything(),
    );
  });

  it.each<[string, Partial<MetaWebhookMessage>]>([
    ['a typed message', { type: 'text', text: { body: 'Excellent' } }],
    ['a tap with no replied-to message', { context: undefined }],
    ['a tap with no text', { button: {} }],
  ])('ignores %s without a lookup', async (_case, over) => {
    const { service, scheduled, feedback } = build();

    await expect(
      service.recordIfFeedbackReply(TENANT, tap(over), CUSTOMER),
    ).resolves.toBe(false);
    expect(scheduled.findOne).not.toHaveBeenCalled();
    expect(feedback.upsert).not.toHaveBeenCalled();
  });

  it('ignores a sender with no linked patient', async () => {
    const { service, feedback } = build();
    await expect(
      service.recordIfFeedbackReply(TENANT, tap(), null),
    ).resolves.toBe(false);
    expect(feedback.upsert).not.toHaveBeenCalled();
  });

  it.each<[string, unknown]>([
    ['a message we never sent', null],
    [
      'a button on another kind of template',
      { ...SENT, template: { id: 't', type: 'appointment.confirmed' } },
    ],
    ['a review request with no appointment', { ...SENT, appointment: null }],
    ["someone else's review request", { ...SENT, recipient_id: 'cust-other' }],
    ['a review request sent to staff', { ...SENT, recipient_type: 'STAFF' }],
  ])('does not record a reply to %s', async (_case, sent) => {
    const { service, feedback } = build(sent);

    await expect(
      service.recordIfFeedbackReply(TENANT, tap(), CUSTOMER),
    ).resolves.toBe(false);
    expect(feedback.upsert).not.toHaveBeenCalled();
  });
});
