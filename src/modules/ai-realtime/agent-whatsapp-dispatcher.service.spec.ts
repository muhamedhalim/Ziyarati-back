import { AgentWhatsappDispatcher } from './agent-whatsapp-dispatcher.service';

const conv = {
  id: 'c1',
  customer: { phone: '+966500000000' },
  whatsapp_account: { id: 'acc' },
};

function build(sendResult: unknown) {
  const messaging = { sendSession: jest.fn().mockResolvedValue(sendResult) };
  const router = {
    resolveForSend: jest
      .fn()
      .mockResolvedValue({ id: 'acc', phoneNumberId: 'p', mode: 'live' }),
  };
  const timeline = { recordProviderMessageId: jest.fn().mockResolvedValue(undefined) };
  const status = { markFailed: jest.fn().mockResolvedValue(undefined) };
  const metrics = { recordOutcomeUnknown: jest.fn() };
  const d = new AgentWhatsappDispatcher(
    messaging as never,
    router as never,
    timeline as never,
    status as never,
    metrics as never,
  );
  return { d, status, metrics };
}

describe('AgentWhatsappDispatcher outcome', () => {
  it('[IDM-08] ambiguous => uncertain: NOT marked FAILED (no resend invitation), counted', async () => {
    const { d, status, metrics } = build({ success: false, ambiguous: true, error: 'timeout' });
    await expect(d.dispatchWithOutcome('t', conv, 'm1', 'hi')).resolves.toBe('uncertain');
    expect(status.markFailed).not.toHaveBeenCalled();
    expect(metrics.recordOutcomeUnknown).toHaveBeenCalledWith('meta', 'staff_reply');
    await expect(d.dispatch('t', conv, 'm1', 'hi')).resolves.toBe(false);
  });

  it('a definite refusal is still marked FAILED', async () => {
    const { d, status } = build({ success: false, error: '400: bad' });
    await expect(d.dispatchWithOutcome('t', conv, 'm1', 'hi')).resolves.toBe('failed');
    expect(status.markFailed).toHaveBeenCalled();
  });

  it('success => sent', async () => {
    const { d } = build({ success: true, providerMessageId: 'w1' });
    await expect(d.dispatchWithOutcome('t', conv, 'm1', 'hi')).resolves.toBe('sent');
  });
});
