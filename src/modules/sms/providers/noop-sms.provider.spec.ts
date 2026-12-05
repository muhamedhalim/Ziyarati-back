import { Logger } from '@nestjs/common';

import { NoopSmsProvider } from './noop-sms.provider';

describe('NoopSmsProvider', () => {
  const original = process.env.NODE_ENV;
  beforeEach(() => {
    jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    NoopSmsProvider.clearSink();
  });
  afterEach(() => {
    process.env.NODE_ENV = original;
    jest.restoreAllMocks();
  });

  it('accepts without any network call and records the message under NODE_ENV=test', async () => {
    const fetchSpy = jest.spyOn(globalThis, 'fetch');
    const p = new NoopSmsProvider();
    const r = await p.send({
      to: '+966501234567',
      body: 'hello 123456 there',
      senderId: '',
    });
    expect(r.status).toBe('ACCEPTED');
    expect(r.providerMessageId).toMatch(/^noop-/);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(NoopSmsProvider.lastMessageFor('+966501234567')).toBe(
      'hello 123456 there',
    );
  });

  it('keeps no sink outside NODE_ENV=test, and reading it throws', async () => {
    process.env.NODE_ENV = 'production';
    const p = new NoopSmsProvider();
    await p.send({ to: '+966501234568', body: 'code 654321', senderId: '' });
    expect(() => NoopSmsProvider.lastMessageFor('+966501234568')).toThrow(
      /NODE_ENV=test/,
    );
    process.env.NODE_ENV = 'test';
    expect(NoopSmsProvider.lastMessageFor('+966501234568')).toBeUndefined();
  });

  it('logs a masked number only', async () => {
    const spy = jest
      .spyOn(Logger.prototype, 'log')
      .mockImplementation(() => undefined);
    await new NoopSmsProvider().send({
      to: '+966501234567',
      body: 'code 111222',
      senderId: '',
    });
    const line = JSON.stringify(spy.mock.calls);
    expect(line).toContain('sms.send.noop');
    expect(line).not.toContain('501234567');
    expect(line).not.toContain('111222');
  });
});
