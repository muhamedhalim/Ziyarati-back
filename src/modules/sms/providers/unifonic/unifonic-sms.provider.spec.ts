import { UnifonicSmsProvider } from './unifonic-sms.provider';

const CONFIG: Record<string, unknown> = {
  UNIFONIC_APP_SID: 'app-sid-secret-value',
  UNIFONIC_SENDER_ID: 'ZiyaraTech',
  UNIFONIC_BASE_URL: 'https://el.cloud.unifonic.com/',
  SMS_SEND_TIMEOUT_MS: 4000,
};
const cfg = { get: (k: string) => CONFIG[k] };
const MSG = {
  to: '+966501234567',
  body: 'Your code is 123456, ok.',
  senderId: 'ZiyaraTech',
};

function response(status: number, body: string): Response {
  return new Response(body, { status });
}

function providerWith(impl: jest.Mock) {
  return new UnifonicSmsProvider(cfg, impl as unknown as typeof fetch);
}

describe('UnifonicSmsProvider', () => {
  it('POSTs AppSid, SenderID, Recipient (no plus) and Body to /rest/SMS/messages', async () => {
    const f = jest
      .fn()
      .mockResolvedValue(
        response(
          200,
          JSON.stringify({ success: true, data: { MessageID: 42 } }),
        ),
      );
    const r = await providerWith(f).send(MSG);
    expect(r).toEqual({ status: 'ACCEPTED', providerMessageId: '42' });
    const [url, init] = f.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('https://el.cloud.unifonic.com/rest/SMS/messages');
    expect(init.method).toBe('POST');
    expect(init.redirect).toBe('error');
    const params = new URLSearchParams(String(init.body));
    expect(params.get('AppSid')).toBe('app-sid-secret-value');
    expect(params.get('SenderID')).toBe('ZiyaraTech');
    expect(params.get('Recipient')).toBe('966501234567');
    expect(params.get('Body')).toBe(MSG.body);
    expect(init.signal).toBeDefined();
  });

  it('maps a 2xx business refusal to REJECTED_PERMANENT with the short provider code', async () => {
    const f = jest.fn().mockResolvedValue(
      response(
        200,
        JSON.stringify({
          success: 'false',
          errorCode: 'ER-05',
          message: 'x',
        }),
      ),
    );
    expect(await providerWith(f).send(MSG)).toEqual({
      status: 'REJECTED_PERMANENT',
      errorCode: 'ER-05',
    });
  });

  it.each([400, 401, 402, 403, 409, 410, 412, 422])(
    'HTTP %i is a permanent rejection (no retry)',
    async (status) => {
      const f = jest.fn().mockResolvedValue(response(status, '{}'));
      expect(await providerWith(f).send(MSG)).toEqual({
        status: 'REJECTED_PERMANENT',
        errorCode: `HTTP_${status}`,
      });
    },
  );

  it.each([429, 500, 502, 503])('HTTP %i is transient', async (status) => {
    const f = jest.fn().mockResolvedValue(response(status, 'oops'));
    expect(await providerWith(f).send(MSG)).toEqual({
      status: 'FAILED_TRANSIENT',
      errorCode: `HTTP_${status}`,
    });
  });

  it('a timeout and a network error are transient and never throw', async () => {
    const timeout = Object.assign(new Error('t'), { name: 'TimeoutError' });
    expect(
      await providerWith(jest.fn().mockRejectedValue(timeout)).send(MSG),
    ).toEqual({
      status: 'FAILED_TRANSIENT',
      errorCode: 'TIMEOUT',
    });
    expect(
      await providerWith(
        jest.fn().mockRejectedValue(new TypeError('fetch failed')),
      ).send(MSG),
    ).toEqual({ status: 'FAILED_TRANSIENT', errorCode: 'NETWORK_ERROR' });
  });

  it('an unreadable 2xx body is transient', async () => {
    const f = jest.fn().mockResolvedValue(response(200, '<html>'));
    expect(await providerWith(f).send(MSG)).toEqual({
      status: 'FAILED_TRANSIENT',
      errorCode: 'MALFORMED_RESPONSE',
    });
  });

  it('drops a provider error code that is not a short code', async () => {
    const f = jest.fn().mockResolvedValue(
      response(
        200,
        JSON.stringify({
          success: false,
          errorCode: 'number 966501234567 blocked',
        }),
      ),
    );
    expect(await providerWith(f).send(MSG)).toEqual({
      status: 'REJECTED_PERMANENT',
      errorCode: 'REJECTED',
    });
  });

  it('exposes the configured Sender ID and never the AppSid', () => {
    const p = providerWith(jest.fn());
    expect(p.senderId).toBe('ZiyaraTech');
    expect(JSON.stringify(p)).not.toContain('app-sid-secret-value');
  });
});
