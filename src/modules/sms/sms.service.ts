import { Inject, Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

import { withTimeout } from '../../common/utils/with-timeout.util';
import type { SmsProvider, SmsSendResult } from './sms-provider.interface';
import {
  checkSmsRecipient,
  parseAllowedCountries,
  type SmsRecipientCheck,
  type SmsRecipientRefusal,
} from './sms-recipient';
import {
  renderSmsTemplate,
  type SmsLocale,
  type SmsTemplateKey,
} from './sms-templates';
import { SMS_PROVIDER } from './sms.tokens';

export interface SendTemplateInput {
  /** Any accepted phone spelling; normalized to E.164 (default country SA). */
  to: string;
  template: SmsTemplateKey;
  locale: SmsLocale;
  variables: Record<string, string>;
  /** Correlates the log lines of one business operation (e.g. an OTP challenge id). */
  correlationId?: string;
}

/** Thrown when the destination may not receive an SMS. Carries no phone number. */
export class SmsRecipientError extends Error {
  constructor(readonly reason: SmsRecipientRefusal) {
    super(`SMS recipient refused: ${reason}`);
    this.name = 'SmsRecipientError';
  }
}

/**
 * The ONLY entry point for sending an SMS (contracts/sms-provider.md). Business modules depend on
 * this service, never on a provider (sms-boundary.spec.ts).
 *
 * Normalizes and checks the destination (mobile, allow-listed country), renders a registered
 * template, calls the bound provider with a timeout and retries once on a transient failure.
 * Logs `sms.send.accepted` / `sms.send.rejected` / `sms.send.failed` with closed fields only:
 * never the number, the body or a variable value.
 */
@Injectable()
export class SmsService {
  private readonly logger = new Logger(SmsService.name);
  private readonly allowedCountries: string[];
  private readonly timeoutMs: number;

  constructor(
    @Inject(SMS_PROVIDER) private readonly provider: SmsProvider,
    config: ConfigService,
  ) {
    this.allowedCountries = parseAllowedCountries(
      config.get<string>('SMS_ALLOWED_COUNTRY_CODES'),
    );
    this.timeoutMs = Number(config.get<number>('SMS_SEND_TIMEOUT_MS') ?? 4000);
  }

  get providerName(): string {
    return this.provider.name;
  }

  /** Pre-flight check a caller can run before doing work for a number (no send). */
  checkRecipient(raw: unknown): SmsRecipientCheck {
    return checkSmsRecipient(raw, this.allowedCountries);
  }

  async sendTemplate(input: SendTemplateInput): Promise<SmsSendResult> {
    const recipient = this.checkRecipient(input.to);
    if (!recipient.ok) throw new SmsRecipientError(recipient.reason);
    const body = renderSmsTemplate(
      input.template,
      input.locale,
      input.variables,
    );
    const message = {
      to: recipient.e164,
      body,
      senderId: this.provider.senderId,
    };

    const started = Date.now();
    let result = await this.attempt(message);
    if (result.status === 'FAILED_TRANSIENT') {
      result = await this.attempt(message);
    }
    const fields = {
      provider: this.provider.name,
      template: input.template,
      locale: input.locale,
      status: result.status,
      errorCode: result.errorCode,
      durationMs: Date.now() - started,
      correlationId: input.correlationId,
    };
    if (result.status === 'ACCEPTED') {
      this.logger.log({
        event: 'sms.send.accepted',
        ...fields,
        message: 'SMS accepted',
      });
    } else if (result.status === 'REJECTED_PERMANENT') {
      this.logger.warn({
        event: 'sms.send.rejected',
        ...fields,
        message: 'SMS rejected',
      });
    } else {
      this.logger.warn({
        event: 'sms.send.failed',
        ...fields,
        message: 'SMS send failed',
      });
    }
    return result;
  }

  /** One provider call, bounded by the send timeout (a backstop to the provider's own). */
  private async attempt(message: {
    to: string;
    body: string;
    senderId: string;
  }): Promise<SmsSendResult> {
    try {
      return await withTimeout(
        this.provider.send(message),
        this.timeoutMs + 500,
        'sms.send',
      );
    } catch {
      return { status: 'FAILED_TRANSIENT', errorCode: 'TIMEOUT' };
    }
  }
}
