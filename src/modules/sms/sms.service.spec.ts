import { Logger } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';

import type { SmsProvider, SmsSendResult } from './sms-provider.interface';
import { SmsRecipientError, SmsService } from './sms.service';

function config(values: Record<string, unknown> = {}): ConfigService {
  return {
    get: (k: string) => values[k],
  } as unknown as ConfigService;
}

function provider(results: SmsSendResult[]): SmsProvider & { send: jest.Mock } {
  const send = jest.fn();
  for (const r of results) send.mockResolvedValueOnce(r);
  send.mockResolvedValue({ status: 'ACCEPTED', providerMessageId: 'x' });
  return { name: 'fake', senderId: 'ZiyaraTech', send };
}

const OTP = {
  template: 'PATIENT_OTP' as const,
  locale: 'en' as const,
  variables: { code: '123456' },
};

describe('SmsService', () => {
  let logSpy: jest.SpyInstance;
  let warnSpy: jest.SpyInstance;
  beforeEach(() => {
    logSpy = jest
      .spyOn(Logger.prototype, 'log')
      .mockImplementation(() => undefined);
    warnSpy = jest
      .spyOn(Logger.prototype, 'warn')
      .mockImplementation(() => undefined);
  });
  afterEach(() => jest.restoreAllMocks());

  it('normalizes a national Saudi mobile to E.164 and sends the rendered template', async () => {
    const p = provider([]);
    const svc = new SmsService(p, config());
    const result = await svc.sendTemplate({ to: '0501234567', ...OTP });
    expect(result.status).toBe('ACCEPTED');
    expect(p.send).toHaveBeenCalledWith({
      to: '+966501234567',
      body: 'Your verification code is 123456, valid for 5 minutes. Do not share it.',
      senderId: 'ZiyaraTech',
    });
  });

  it('refuses an invalid number, a landline and a country outside the allow-list', async () => {
    const svc = new SmsService(provider([]), config());
    await expect(
      svc.sendTemplate({ to: 'not-a-phone', ...OTP }),
    ).rejects.toMatchObject({
      reason: 'INVALID',
    });
    // Riyadh landline.
    await expect(
      svc.sendTemplate({ to: '+966112345678', ...OTP }),
    ).rejects.toMatchObject({
      reason: 'NOT_MOBILE',
    });
    // UAE mobile while only SA is allowed.
    await expect(
      svc.sendTemplate({ to: '+971501234567', ...OTP }),
    ).rejects.toBeInstanceOf(SmsRecipientError);
  });

  it('accepts another country once it is allow-listed', async () => {
    const svc = new SmsService(
      provider([]),
      config({ SMS_ALLOWED_COUNTRY_CODES: 'SA,AE' }),
    );
    await expect(
      svc.sendTemplate({ to: '+971501234567', ...OTP }),
    ).resolves.toMatchObject({
      status: 'ACCEPTED',
    });
  });

  it('retries exactly once on a transient failure', async () => {
    const p = provider([
      { status: 'FAILED_TRANSIENT', errorCode: 'HTTP_503' },
      { status: 'ACCEPTED', providerMessageId: 'm1' },
    ]);
    const svc = new SmsService(p, config());
    await expect(
      svc.sendTemplate({ to: '+966501234567', ...OTP }),
    ).resolves.toMatchObject({
      status: 'ACCEPTED',
    });
    expect(p.send).toHaveBeenCalledTimes(2);

    const p2 = provider([
      { status: 'FAILED_TRANSIENT', errorCode: 'HTTP_503' },
      { status: 'FAILED_TRANSIENT', errorCode: 'HTTP_503' },
    ]);
    const svc2 = new SmsService(p2, config());
    await expect(
      svc2.sendTemplate({ to: '+966501234567', ...OTP }),
    ).resolves.toMatchObject({
      status: 'FAILED_TRANSIENT',
    });
    expect(p2.send).toHaveBeenCalledTimes(2);
  });

  it('never retries a permanent rejection', async () => {
    const p = provider([
      { status: 'REJECTED_PERMANENT', errorCode: 'HTTP_402' },
    ]);
    const svc = new SmsService(p, config());
    await svc.sendTemplate({ to: '+966501234567', ...OTP });
    expect(p.send).toHaveBeenCalledTimes(1);
  });

  it('treats a provider that never answers as transient (timeout backstop)', async () => {
    jest.useFakeTimers();
    try {
      const p = provider([]);
      p.send.mockImplementation(() => new Promise(() => undefined));
      const svc = new SmsService(p, config({ SMS_SEND_TIMEOUT_MS: 1000 }));
      const pending = svc.sendTemplate({ to: '+966501234567', ...OTP });
      await jest.advanceTimersByTimeAsync(1500);
      await jest.advanceTimersByTimeAsync(1500);
      await expect(pending).resolves.toMatchObject({
        status: 'FAILED_TRANSIENT',
        errorCode: 'TIMEOUT',
      });
    } finally {
      jest.useRealTimers();
    }
  });

  it('logs closed fields only: no number, body or code', async () => {
    const p = provider([
      { status: 'REJECTED_PERMANENT', errorCode: 'HTTP_402' },
    ]);
    const svc = new SmsService(p, config());
    await svc.sendTemplate({ to: '0501234567', ...OTP, correlationId: 'c-1' });
    await svc.sendTemplate({ to: '0501234567', ...OTP });
    const lines = JSON.stringify([...logSpy.mock.calls, ...warnSpy.mock.calls]);
    expect(lines).toContain('sms.send.rejected');
    expect(lines).toContain('sms.send.accepted');
    expect(lines).not.toMatch(/50123|0501234567|123456|verification code/);
  });
});
