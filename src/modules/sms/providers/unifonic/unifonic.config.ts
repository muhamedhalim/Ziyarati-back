import type { ConfigService } from '@nestjs/config';

/**
 * Unifonic adapter configuration. Read from configuration only (never from a request).
 *
 * - `appSid` is a secret (Secrets Manager `<prefix>/app`, key UNIFONIC_APP_SID).
 * - `senderId` is the CST-registered alphanumeric Sender ID (UNIFONIC_SENDER_ID).
 * - `baseUrl` defaults to the Unifonic cloud host registered in subprocessor-register.ts.
 *
 * Research Q1 (to confirm in the Unifonic portal before go-live): request encoding and recipient
 * format. The adapter sends form-encoded parameters and an international number without `+`;
 * both choices are isolated in `unifonic-sms.provider.ts` (`buildRequest`).
 */
export interface UnifonicConfig {
  appSid: string;
  senderId: string;
  baseUrl: string;
  timeoutMs: number;
}

export const UNIFONIC_DEFAULT_BASE_URL = 'https://el.cloud.unifonic.com';
export const UNIFONIC_SEND_PATH = '/rest/SMS/messages';

export function readUnifonicConfig(
  config: Pick<ConfigService, 'get'>,
): UnifonicConfig {
  return {
    appSid: String(config.get<string>('UNIFONIC_APP_SID') ?? ''),
    senderId: String(config.get<string>('UNIFONIC_SENDER_ID') ?? ''),
    baseUrl: String(
      config.get<string>('UNIFONIC_BASE_URL') || UNIFONIC_DEFAULT_BASE_URL,
    ).replace(/\/+$/, ''),
    timeoutMs: Number(config.get<number>('SMS_SEND_TIMEOUT_MS') ?? 4000),
  };
}
