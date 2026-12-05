/**
 * Spec 022 — the SMS provider seam (contracts/sms-provider.md).
 *
 * Business code never sees this interface: it calls `SmsService.sendTemplate`. Only `SmsModule`
 * binds an implementation, chosen by the `SMS_PROVIDER` setting (sms-provider.registry.ts), so
 * switching providers is one configuration value.
 */
export interface SmsMessage {
  /** E.164, already normalized and allow-listed by SmsService. */
  to: string;
  /** Rendered from a registered template, never free text. */
  body: string;
  /** The registered Sender ID, from configuration. */
  senderId: string;
}

export type SmsSendStatus =
  | 'ACCEPTED'
  | 'REJECTED_PERMANENT'
  | 'FAILED_TRANSIENT';

export interface SmsSendResult {
  status: SmsSendStatus;
  providerMessageId?: string;
  /** Closed vocabulary after mapping (never a provider message or payload). */
  errorCode?: string;
}

export interface SmsProvider {
  /** Stable label used in logs and metrics: 'noop' | 'unifonic' | future. */
  readonly name: string;
  /** The Sender ID this provider sends with (empty for noop). */
  readonly senderId: string;
  /** Never throws for an expected failure: maps it to a status instead. */
  send(message: SmsMessage): Promise<SmsSendResult>;
}
