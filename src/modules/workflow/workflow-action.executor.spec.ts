import { WorkflowActionExecutor } from './workflow-action.executor';
import { EmailService } from '../email/email.service';
import { WhatsappMessagingService } from '../whatsapp/whatsapp-messaging.service';
import { WhatsappMessageRouter } from '../whatsapp/routing/whatsapp-message.router';
import { WhatsappExecutionService } from '../whatsapp/whatsapp-execution.service';
import { WhatsappTemplateService } from '../whatsapp/whatsapp-template.service';
import { WHATSAPP_DELIVERY_STATUS } from '../whatsapp/whatsapp.constants';
import { WorkflowRecipientResolver } from './workflow-recipient.resolver';
import { WhatsappServiceWindowService } from '../whatsapp/whatsapp-service-window.service';
import {
  WORKFLOW_ACTION_TYPE,
  WORKFLOW_RECIPIENT_TYPE,
} from './workflow.constants';

describe('WorkflowActionExecutor', () => {
  let email: { send: jest.Mock };
  let whatsappMessaging: { sendSession: jest.Mock };
  let whatsappRouter: { resolveForSend: jest.Mock };
  let whatsappExecution: {
    claimBySourceRef: jest.Mock;
    finalizeBySourceRef: jest.Mock;
    sendTemplateMessage: jest.Mock;
    failUnsentClaim: jest.Mock;
  };
  let serviceWindow: { isOpen: jest.Mock };
  let whatsappTemplates: { getSendableTemplate: jest.Mock };
  let recipients: { resolve: jest.Mock; placeholderValues: jest.Mock };
  let executor: WorkflowActionExecutor;

  const RUN_ID = 'run-1';
  const ACTION_INDEX = 2;
  const EXPECTED_KEY = `workflow-action:${RUN_ID}:${ACTION_INDEX}`;
  const CUSTOMER_CONTACT = { phone: '9665', email: 'customer@example.com' };

  beforeEach(() => {
    email = { send: jest.fn().mockResolvedValue(undefined) };
    whatsappMessaging = {
      sendSession: jest
        .fn()
        .mockResolvedValue({ success: true, providerMessageId: 'wamid.1' }),
    };
    whatsappRouter = {
      resolveForSend: jest.fn().mockResolvedValue({
        id: 'acc-1',
        phoneNumberId: 'pid-1',
        mode: 'REAL',
      }),
    };
    whatsappExecution = {
      claimBySourceRef: jest
        .fn()
        .mockResolvedValue({ claimed: true, log: { id: 'log-1' } }),
      finalizeBySourceRef: jest.fn().mockResolvedValue(undefined),
      sendTemplateMessage: jest.fn().mockResolvedValue({
        status: WHATSAPP_DELIVERY_STATUS.SENT,
        providerMessageId: 'wamid.T',
      }),
      failUnsentClaim: jest.fn().mockResolvedValue(undefined),
    };
    serviceWindow = { isOpen: jest.fn().mockResolvedValue(true) };
    whatsappTemplates = { getSendableTemplate: jest.fn() };
    recipients = {
      resolve: jest.fn().mockResolvedValue(CUSTOMER_CONTACT),
      placeholderValues: jest.fn().mockResolvedValue({}),
    };

    executor = new WorkflowActionExecutor(
      email as unknown as EmailService,
      whatsappMessaging as unknown as WhatsappMessagingService,
      whatsappRouter as unknown as WhatsappMessageRouter,
      whatsappExecution as unknown as WhatsappExecutionService,
      whatsappTemplates as unknown as WhatsappTemplateService,
      recipients as unknown as WorkflowRecipientResolver,
      serviceWindow as unknown as WhatsappServiceWindowService,
    );
  });

  const run = (
    overrides: {
      type?: string;
      recipientType?: string;
      config?: Record<string, unknown>;
      dryRun?: boolean;
      context?: Record<string, unknown>;
    } = {},
  ) =>
    executor.execute(
      't1',
      RUN_ID,
      ACTION_INDEX,
      {
        type: overrides.type ?? WORKFLOW_ACTION_TYPE.EMAIL,
        recipientType:
          overrides.recipientType ?? WORKFLOW_RECIPIENT_TYPE.CUSTOMER,
        config: overrides.config ?? {},
      } as never,
      overrides.context ?? {},
      overrides.dryRun,
    );

  it('fails a FULLY missing recipientType before any recipient/type dispatch', async () => {
    const res = await run({ recipientType: '' as never });
    expect(res).toMatchObject({ status: 'FAILED' });
    expect(res.detail).toMatch(/recipientType/i);
    expect(recipients.resolve).not.toHaveBeenCalled();
  });

  it('rejects an unknown action type', async () => {
    const res = await run({ type: 'NOTIFICATION' });
    expect(res).toMatchObject({
      status: 'FAILED',
      detail: expect.stringContaining('Unknown action type'),
    });
  });

  describe('EMAIL', () => {
    it('resolves the recipient via WorkflowRecipientResolver, then sends with a business idempotencyKey', async () => {
      const res = await run({ config: { subject: 'Hi', body: 'there' } });
      expect(recipients.resolve).toHaveBeenCalledWith(
        't1',
        WORKFLOW_RECIPIENT_TYPE.CUSTOMER,
        {},
      );
      expect(email.send).toHaveBeenCalledWith(
        expect.objectContaining({
          to: CUSTOMER_CONTACT.email,
          idempotencyKey: EXPECTED_KEY,
          template: 'generic',
        }),
      );
      expect(res).toMatchObject({ status: 'SUCCEEDED' });
    });

    it('fails cleanly when the recipient has no resolvable email (e.g. STAFF user with no email on file)', async () => {
      recipients.resolve.mockResolvedValue({ phone: '9665' });
      const res = await run({ recipientType: WORKFLOW_RECIPIENT_TYPE.STAFF });
      expect(res).toMatchObject({ status: 'FAILED' });
      expect(email.send).not.toHaveBeenCalled();
    });

    it('dry run resolves the recipient but never calls EmailService, and never echoes the address', async () => {
      const res = await run({ dryRun: true });
      expect(recipients.resolve).toHaveBeenCalled();
      expect(email.send).not.toHaveBeenCalled();
      expect(res).toMatchObject({ status: 'SUCCEEDED' });
      expect(res.detail).not.toContain(CUSTOMER_CONTACT.email);
    });
  });

  describe('WHATSAPP', () => {
    it('claims by sourceRef BEFORE sending, then finalizes the SAME claimed row on success', async () => {
      const res = await run({
        type: WORKFLOW_ACTION_TYPE.WHATSAPP,
        config: { text: 'hi' },
      });

      expect(whatsappExecution.claimBySourceRef).toHaveBeenCalledWith(
        't1',
        expect.any(String),
        EXPECTED_KEY,
      );
      expect(whatsappMessaging.sendSession).toHaveBeenCalledWith(
        expect.objectContaining({ to: CUSTOMER_CONTACT.phone, text: 'hi' }),
      );
      expect(whatsappExecution.finalizeBySourceRef).toHaveBeenCalledWith(
        'log-1',
        WHATSAPP_DELIVERY_STATUS.SENT,
        expect.objectContaining({ providerRef: 'wamid.1' }),
      );
      expect(res).toMatchObject({ status: 'SUCCEEDED' });
    });

    describe('message placeholders', () => {
      it("renders {{customerName}} / {{clinicName}} from the run's patient and clinic before sending", async () => {
        recipients.placeholderValues.mockResolvedValue({
          customerName: 'Sara',
          clinicName: 'Al Noor Clinic',
        });

        await run({
          type: WORKFLOW_ACTION_TYPE.WHATSAPP,
          config: {
            text: 'Happy Birthday, {{customerName}}! — {{clinicName}}',
          },
        });

        expect(recipients.placeholderValues).toHaveBeenCalledWith('t1', {});
        expect(whatsappMessaging.sendSession).toHaveBeenCalledWith(
          expect.objectContaining({
            text: 'Happy Birthday, Sara! — Al Noor Clinic',
          }),
        );
      });

      it('sends a clean message (never a literal "{{customerName}}") when the patient has no name on file', async () => {
        recipients.placeholderValues.mockResolvedValue({
          clinicName: 'Al Noor Clinic',
        });

        await run({
          type: WORKFLOW_ACTION_TYPE.WHATSAPP,
          config: {
            text: 'Happy Birthday, {{customerName}}! — {{clinicName}}',
          },
        });

        expect(whatsappMessaging.sendSession).toHaveBeenCalledWith(
          expect.objectContaining({
            text: 'Happy Birthday! — Al Noor Clinic',
          }),
        );
      });

      it('does no extra lookups and leaves text untouched when it has no known placeholder (every pre-existing workflow)', async () => {
        await run({
          type: WORKFLOW_ACTION_TYPE.WHATSAPP,
          config: { text: 'Your appointment {{someOtherThing}} is booked.' },
        });

        expect(recipients.placeholderValues).not.toHaveBeenCalled();
        expect(whatsappMessaging.sendSession).toHaveBeenCalledWith(
          expect.objectContaining({
            text: 'Your appointment {{someOtherThing}} is booked.',
          }),
        );
      });

      it('fills workflow placeholders inside TEMPLATE variables, then sends the template (not text)', async () => {
        recipients.placeholderValues.mockResolvedValue({
          customerName: 'Sara',
        });
        whatsappTemplates.getSendableTemplate.mockResolvedValue({
          id: 'tpl-1',
          name: 'reminder',
          language: 'ar',
          components: { components: [{ type: 'BODY', text: 'Hi {{1}}' }] },
        });

        await run({
          type: WORKFLOW_ACTION_TYPE.WHATSAPP,
          config: {
            templateId: 'tpl-1',
            variables: { '1': '{{customerName}}' },
          },
        });

        expect(whatsappExecution.sendTemplateMessage).toHaveBeenCalledWith(
          't1',
          'tpl-1',
          expect.objectContaining({ variables: { '1': 'Sara' } }),
          { logId: 'log-1' },
        );
        expect(whatsappMessaging.sendSession).not.toHaveBeenCalled();
      });
    });

    it('fails cleanly (no send attempted) when the recipient has no resolvable phone number', async () => {
      recipients.resolve.mockResolvedValue({ email: 'x@y.com' });
      const res = await run({
        type: WORKFLOW_ACTION_TYPE.WHATSAPP,
        config: { text: 'hi' },
      });
      expect(res).toMatchObject({ status: 'FAILED' });
      expect(whatsappExecution.claimBySourceRef).not.toHaveBeenCalled();
    });

    it('requires `text` or a templateId — fails cleanly with neither', async () => {
      const res = await run({
        type: WORKFLOW_ACTION_TYPE.WHATSAPP,
        config: {},
      });
      expect(res).toMatchObject({ status: 'FAILED' });
      expect(whatsappExecution.claimBySourceRef).not.toHaveBeenCalled();
    });

    describe('TEMPLATE path (audit R1: type=template, never free text)', () => {
      const TEMPLATE = {
        id: 'tpl-1',
        name: 'appointment_reminder_ar',
        language: 'ar',
        components: {
          components: [{ type: 'BODY', text: 'Hi {{1}}, see you on {{2}}.' }],
        },
      };
      beforeEach(() => {
        whatsappTemplates.getSendableTemplate.mockResolvedValue(TEMPLATE);
      });
      const send = (over: Partial<Parameters<typeof run>[0]> = {}) =>
        run({
          type: WORKFLOW_ACTION_TYPE.WHATSAPP,
          config: {
            templateId: 'tpl-1',
            variables: { '1': 'Sara', '2': '2026-06-15' },
          },
          ...over,
        });

      it('claims a QUEUED row by the business key and hands it to the send seam with the variables', async () => {
        const res = await send({
          context: { customerId: 'cus-1', branchId: 'br-1' },
        });
        expect(whatsappTemplates.getSendableTemplate).toHaveBeenCalledWith(
          't1',
          'tpl-1',
        );
        expect(whatsappExecution.claimBySourceRef).toHaveBeenCalledWith(
          't1',
          expect.any(String),
          EXPECTED_KEY,
          WHATSAPP_DELIVERY_STATUS.QUEUED,
        );
        expect(whatsappExecution.sendTemplateMessage).toHaveBeenCalledWith(
          't1',
          'tpl-1',
          {
            customerId: 'cus-1',
            toWaId: undefined,
            branchId: 'br-1',
            variables: { '1': 'Sara', '2': '2026-06-15' },
          },
          { logId: 'log-1' },
        );
        expect(whatsappMessaging.sendSession).not.toHaveBeenCalled();
        expect(serviceWindow.isOpen).not.toHaveBeenCalled();
        expect(res).toMatchObject({ status: 'SUCCEEDED' });
      });

      it('addresses a STAFF recipient by number (no patient consent to apply)', async () => {
        await send({
          recipientType: WORKFLOW_RECIPIENT_TYPE.STAFF,
          context: { staffId: 's1' },
        });
        expect(whatsappExecution.sendTemplateMessage).toHaveBeenCalledWith(
          't1',
          'tpl-1',
          expect.objectContaining({
            customerId: undefined,
            toWaId: CUSTOMER_CONTACT.phone,
          }),
          { logId: 'log-1' },
        );
      });

      it('settles the claimed row FAILED (never left SENDING) when the seam refuses (consent, WABA, quota)', async () => {
        whatsappExecution.sendTemplateMessage.mockRejectedValueOnce(
          new Error(
            'This recipient has not given marketing consent for WhatsApp',
          ),
        );
        const res = await send();
        expect(whatsappExecution.failUnsentClaim).toHaveBeenCalledWith(
          't1',
          'log-1',
          expect.stringContaining('marketing consent'),
        );
        expect(res).toMatchObject({ status: 'FAILED' });
      });

      it('re-hands a row still QUEUED to the seam (its atomic claim decides), but never a final one', async () => {
        whatsappExecution.claimBySourceRef.mockResolvedValueOnce({
          claimed: false,
          log: { id: 'log-1', status: WHATSAPP_DELIVERY_STATUS.QUEUED },
        });
        await send();
        expect(whatsappExecution.sendTemplateMessage).toHaveBeenCalledTimes(1);

        whatsappExecution.claimBySourceRef.mockResolvedValueOnce({
          claimed: false,
          log: { id: 'log-1', status: WHATSAPP_DELIVERY_STATUS.SENT },
        });
        const res = await send();
        expect(whatsappExecution.sendTemplateMessage).toHaveBeenCalledTimes(1);
        expect(res).toMatchObject({ status: 'SUCCEEDED' });
      });

      it('reports a duplicate in-flight claim without sending twice', async () => {
        whatsappExecution.sendTemplateMessage.mockResolvedValueOnce({
          status: WHATSAPP_DELIVERY_STATUS.SENDING,
          duplicate: true,
        });
        const res = await send();
        expect(res).toMatchObject({
          status: 'SUCCEEDED',
          detail: expect.stringContaining('in flight'),
        });
      });

      it('reports a Meta failure as FAILED, and an ambiguous one as "unknown"', async () => {
        whatsappExecution.sendTemplateMessage.mockResolvedValueOnce({
          status: WHATSAPP_DELIVERY_STATUS.FAILED,
          error: '(#132001) Template name does not exist in the translation',
        });
        expect(await send()).toMatchObject({
          status: 'FAILED',
          detail: expect.stringContaining('132001'),
        });
        whatsappExecution.sendTemplateMessage.mockResolvedValueOnce({
          status: WHATSAPP_DELIVERY_STATUS.FAILED,
          ambiguous: true,
          error: 'timeout',
        });
        expect(await send()).toMatchObject({
          status: 'FAILED',
          detail: expect.stringContaining('unknown'),
        });
      });

      it('a dry run validates template + variables, never claims or sends', async () => {
        const res = await send({ dryRun: true });
        expect(res).toMatchObject({ status: 'SUCCEEDED' });
        expect(res.detail).toContain('appointment_reminder_ar');
        expect(whatsappExecution.claimBySourceRef).not.toHaveBeenCalled();
        expect(whatsappExecution.sendTemplateMessage).not.toHaveBeenCalled();
      });
    });

    it('fails with the missing variable names when the template needs a variable not supplied', async () => {
      whatsappTemplates.getSendableTemplate.mockResolvedValue({
        id: 'tpl-1',
        components: { components: [{ type: 'BODY', text: 'Hi {{1}}.' }] },
      });
      const res = await run({
        type: WORKFLOW_ACTION_TYPE.WHATSAPP,
        config: { templateId: 'tpl-1' },
      });
      expect(res).toMatchObject({ status: 'FAILED' });
      expect(res.detail).toContain('1');
      expect(whatsappExecution.claimBySourceRef).not.toHaveBeenCalled();
      expect(whatsappExecution.sendTemplateMessage).not.toHaveBeenCalled();
    });

    it('surfaces a not-approved/not-found template as a FAILED outcome (never throws out of execute())', async () => {
      whatsappTemplates.getSendableTemplate.mockRejectedValue(
        new Error('Only approved templates can be sent'),
      );
      const res = await run({
        type: WORKFLOW_ACTION_TYPE.WHATSAPP,
        config: { templateId: 'tpl-1' },
      });
      expect(res).toMatchObject({
        status: 'FAILED',
        detail: expect.stringContaining('approved'),
      });
    });

    it('never calls sendSession a second time when the claim is already taken — the double-send this closes', async () => {
      whatsappExecution.claimBySourceRef.mockResolvedValueOnce({
        claimed: false,
        log: { id: 'log-1' },
      });
      const res = await run({
        type: WORKFLOW_ACTION_TYPE.WHATSAPP,
        config: { text: 'hi' },
      });
      expect(whatsappMessaging.sendSession).not.toHaveBeenCalled();
      expect(res).toMatchObject({ status: 'SUCCEEDED' });
    });

    it('[IDM-14] a retry of an action whose first attempt was UNCERTAIN / FAILED reports FAILED (never "sent") and still does not resend', async () => {
      for (const status of ['SEND_UNCERTAIN', 'FAILED']) {
        whatsappExecution.claimBySourceRef.mockResolvedValueOnce({
          claimed: false,
          log: { id: 'log-1', status },
        });
        const res = await run({
          type: WORKFLOW_ACTION_TYPE.WHATSAPP,
          config: { text: 'hi' },
        });
        expect(res).toMatchObject({ status: 'FAILED' });
      }
      expect(whatsappMessaging.sendSession).not.toHaveBeenCalled();
    });

    it('[IDM-14] an ambiguous send is finalized SEND_UNCERTAIN, not FAILED', async () => {
      whatsappMessaging.sendSession.mockResolvedValueOnce({
        success: false,
        error: 'Meta API timeout',
        ambiguous: true,
      });
      const res = await run({
        type: WORKFLOW_ACTION_TYPE.WHATSAPP,
        config: { text: 'hi' },
      });
      expect(whatsappExecution.finalizeBySourceRef).toHaveBeenCalledWith(
        'log-1',
        WHATSAPP_DELIVERY_STATUS.UNCERTAIN,
        expect.any(Object),
      );
      expect(res).toMatchObject({
        status: 'FAILED',
        detail: expect.stringContaining('unknown'),
      });
    });

    it('fails WITHOUT claiming (nothing left dangling) when no usable WhatsApp account resolves', async () => {
      whatsappRouter.resolveForSend.mockRejectedValueOnce(
        new Error('no account'),
      );
      const res = await run({
        type: WORKFLOW_ACTION_TYPE.WHATSAPP,
        config: { text: 'hi' },
      });
      expect(whatsappExecution.claimBySourceRef).not.toHaveBeenCalled();
      expect(res).toMatchObject({ status: 'FAILED' });
    });

    describe('free text and the 24-hour customer service window', () => {
      it("checks the window on the resolved number for the run's patient", async () => {
        await run({
          type: WORKFLOW_ACTION_TYPE.WHATSAPP,
          config: { text: 'hi' },
          context: { customerId: 'cus-1' },
        });
        expect(serviceWindow.isOpen).toHaveBeenCalledWith(
          't1',
          'acc-1',
          'cus-1',
        );
      });

      it('SKIPS free text when the window is closed: no claim, no send, a reason that names templates', async () => {
        serviceWindow.isOpen.mockResolvedValue(false);
        const res = await run({
          type: WORKFLOW_ACTION_TYPE.WHATSAPP,
          config: { text: 'hi' },
          context: { customerId: 'cus-1' },
        });
        expect(res.status).toBe('SKIPPED');
        expect(res.detail).toMatch(/24 hours/);
        expect(res.detail).toMatch(/template/);
        expect(res.detail).not.toContain(CUSTOMER_CONTACT.phone);
        expect(whatsappExecution.claimBySourceRef).not.toHaveBeenCalled();
        expect(whatsappMessaging.sendSession).not.toHaveBeenCalled();
      });

      it('a dry run reports the closed window too', async () => {
        serviceWindow.isOpen.mockResolvedValue(false);
        const res = await run({
          type: WORKFLOW_ACTION_TYPE.WHATSAPP,
          config: { text: 'hi' },
          dryRun: true,
        });
        expect(res.status).toBe('SKIPPED');
        expect(res.detail?.startsWith('[dry run]')).toBe(true);
      });
    });

    it('dry run resolves the recipient and renders the template, but never claims/sends, and never echoes the phone number', async () => {
      const res = await run({
        type: WORKFLOW_ACTION_TYPE.WHATSAPP,
        config: { text: 'hi' },
        dryRun: true,
      });
      expect(whatsappExecution.claimBySourceRef).not.toHaveBeenCalled();
      expect(whatsappMessaging.sendSession).not.toHaveBeenCalled();
      expect(res).toMatchObject({ status: 'SUCCEEDED' });
      expect(res.detail).not.toContain(CUSTOMER_CONTACT.phone);
    });

    describe('opt-out (business-initiated sends honour STOP)', () => {
      const OPTED_OUT = {
        ...CUSTOMER_CONTACT,
        optedOutAt: new Date('2026-10-01'),
      };

      it('SKIPS a CUSTOMER recipient who opted out: no claim, no send, not a failure', async () => {
        recipients.resolve.mockResolvedValue(OPTED_OUT);
        const res = await run({
          type: WORKFLOW_ACTION_TYPE.WHATSAPP,
          config: { text: 'hi' },
        });
        expect(res.status).toBe('SKIPPED');
        expect(res.detail).toMatch(/opted out/);
        expect(res.detail).not.toContain(CUSTOMER_CONTACT.phone);
        expect(whatsappExecution.claimBySourceRef).not.toHaveBeenCalled();
        expect(whatsappRouter.resolveForSend).not.toHaveBeenCalled();
        expect(whatsappMessaging.sendSession).not.toHaveBeenCalled();
      });

      it('a dry run reports the same decision instead of claiming it would send', async () => {
        recipients.resolve.mockResolvedValue(OPTED_OUT);
        const res = await run({
          type: WORKFLOW_ACTION_TYPE.WHATSAPP,
          config: { text: 'hi' },
          dryRun: true,
        });
        expect(res.status).toBe('SKIPPED');
        expect(res.detail?.startsWith('[dry run]')).toBe(true);
        expect(res.detail).toMatch(/opted out/);
      });

      it('still validates the message first (a missing text is a FAILED config error, not a silent skip)', async () => {
        recipients.resolve.mockResolvedValue(OPTED_OUT);
        const res = await run({
          type: WORKFLOW_ACTION_TYPE.WHATSAPP,
          config: {},
        });
        expect(res.status).toBe('FAILED');
      });

      it('never blocks a STAFF recipient (a clinic employee carries no patient opt-out)', async () => {
        recipients.resolve.mockResolvedValue(OPTED_OUT);
        const res = await run({
          type: WORKFLOW_ACTION_TYPE.WHATSAPP,
          recipientType: WORKFLOW_RECIPIENT_TYPE.STAFF,
          config: { text: 'hi' },
        });
        expect(res.status).toBe('SUCCEEDED');
        expect(whatsappMessaging.sendSession).toHaveBeenCalledTimes(1);
      });

      it('sends normally to a CUSTOMER who has not opted out', async () => {
        recipients.resolve.mockResolvedValue({
          ...CUSTOMER_CONTACT,
          optedOutAt: null,
        });
        const res = await run({
          type: WORKFLOW_ACTION_TYPE.WHATSAPP,
          config: { text: 'hi' },
        });
        expect(res.status).toBe('SUCCEEDED');
        expect(whatsappMessaging.sendSession).toHaveBeenCalledTimes(1);
      });

      it('leaves the EMAIL action alone (out of scope here)', async () => {
        recipients.resolve.mockResolvedValue(OPTED_OUT);
        const res = await run({ type: WORKFLOW_ACTION_TYPE.EMAIL });
        expect(res.status).toBe('SUCCEEDED');
      });
    });
  });
});
