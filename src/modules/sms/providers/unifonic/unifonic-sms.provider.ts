import type { ConfigService } from '@nestjs/config';

import type {
  SmsMessage,
  SmsProvider,
  SmsSendResult,
} from '../../sms-provider.interface';
import {
  readUnifonicConfig,
  UNIFONIC_SEND_PATH,
  type UnifonicConfig,
} from './unifonic.config';
import { mapUnifonicError, mapUnifonicHttp } from './unifonic-error-map';

/**
 * Unifonic SMS adapter (spec 022, task T012). The only file that talks to Unifonic.
 *
 * `POST {UNIFONIC_BASE_URL}/rest/SMS/messages` with AppSid, SenderID, Recipient and Body. Never
 * throws for an expected failure; never logs the AppSid, the body or the number. Transient
 * failures (5xx / 429 / timeout / network) are logged as `provider.request.failed` with
 * `provider: 'unifonic'` by the shared fetch instrumentation (provider-instrumentation.ts), which
 * feeds the existing `ProviderFailures{Provider=unifonic}` CloudWatch metric.
 */
export class UnifonicSmsProvider implements SmsProvider {
  readonly name = 'unifonic';
  // An ES private field: never enumerable, so serializing the provider cannot expose the AppSid.
  readonly #cfg: UnifonicConfig;

  constructor(
    config: Pick<ConfigService, 'get'>,
    private readonly fetchImpl: typeof fetch = (input, init) =>
      fetch(input, init),
  ) {
    this.#cfg = readUnifonicConfig(config);
  }

  get senderId(): string {
    return this.#cfg.senderId;
  }

  /** Q1 isolation point: request encoding and recipient format live here only. */
  buildRequest(message: SmsMessage): { url: string; init: RequestInit } {
    const form = new URLSearchParams({
      AppSid: this.#cfg.appSid,
      SenderID: message.senderId || this.#cfg.senderId,
      // International format without the leading "+" (e.g. 966501234567).
      Recipient: message.to.replace(/^\+/, ''),
      Body: message.body,
      responseType: 'JSON',
    });
    return {
      url: `${this.#cfg.baseUrl}${UNIFONIC_SEND_PATH}`,
      init: {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          Accept: 'application/json',
        },
        body: form.toString(),
        signal: AbortSignal.timeout(this.#cfg.timeoutMs),
        redirect: 'error',
      },
    };
  }

  async send(message: SmsMessage): Promise<SmsSendResult> {
    const { url, init } = this.buildRequest(message);
    try {
      const res = await this.fetchImpl(url, init);
      const text = await res.text().catch(() => '');
      return mapUnifonicHttp(res.status, text);
    } catch (err) {
      return mapUnifonicError(err);
    }
  }
}
