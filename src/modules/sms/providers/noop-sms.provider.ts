import { randomUUID } from 'node:crypto';
import { Logger } from '@nestjs/common';

import { maskPhone } from '../../../common/utils/phone-backfill.util';
import type {
  SmsMessage,
  SmsProvider,
  SmsSendResult,
} from '../sms-provider.interface';

/**
 * Development / test SMS provider: sends nothing, makes no network call, always accepts.
 *
 * Under `NODE_ENV=test` ONLY it remembers the last message sent to each number, so e2e suites can
 * read an OTP without a real handset (`NoopSmsProvider.lastMessageFor`). In every other
 * environment the sink is never written and reading it throws, so a code can never be recovered
 * outside a test process. Production refuses this provider while OTP is on (env.validation.ts).
 */
export class NoopSmsProvider implements SmsProvider {
  readonly name = 'noop';
  readonly senderId = '';
  private static readonly logger = new Logger('NoopSmsProvider');
  private static readonly sink = new Map<string, string>();

  private static testSinkEnabled(): boolean {
    return process.env.NODE_ENV === 'test';
  }

  send(message: SmsMessage): Promise<SmsSendResult> {
    if (NoopSmsProvider.testSinkEnabled()) {
      NoopSmsProvider.sink.set(message.to, message.body);
    }
    NoopSmsProvider.logger.log({
      event: 'sms.send.noop',
      provider: this.name,
      to: maskPhone(message.to),
      message: 'SMS not sent (noop provider)',
    });
    return Promise.resolve({
      status: 'ACCEPTED',
      providerMessageId: `noop-${randomUUID()}`,
    });
  }

  /** Test-only: the last body sent to `e164`. Throws outside NODE_ENV=test. */
  static lastMessageFor(e164: string): string | undefined {
    if (!NoopSmsProvider.testSinkEnabled()) {
      throw new Error('The noop SMS sink exists only under NODE_ENV=test');
    }
    return NoopSmsProvider.sink.get(e164);
  }

  /** Test-only: forget every captured message. */
  static clearSink(): void {
    NoopSmsProvider.sink.clear();
  }
}
