/**
 * The NPHIES gateway seam (spec 020, task T058; contracts/nphies-gateway-provider.md G-1..G-9).
 * Exactly one implementation is bound per process. The provider never builds, alters, re-serialises
 * or logs the body, and never interprets business content (classification is `fhir/response-classifier`).
 */

export type NphiesEnvironment = 'simulated' | 'oba' | 'production';

export interface NphiesClientCredential {
  environment: 'oba' | 'production';
  /** In memory only. */
  certificatePem: string;
  /** In memory only. Never serialised or logged. */
  privateKeyPem: string;
  /** Log-safe. */
  fingerprintSha256: string;
}

export interface NphiesTransmitRequest {
  /** `nphies_messages.id`, log-safe. */
  messageId: string;
  correlationId: string;
  /** The exact stored bytes. */
  body: Buffer;
  /** Required by `oba` and `production`; absent in `simulated`. */
  credential?: NphiesClientCredential;
  /** Configurable; the numeric NPHIES limit is UNKNOWN (OQ-NET-05). */
  timeoutMs: number;
}

export type NphiesTransmitResult =
  | {
      kind: 'NO_RESPONSE';
      reason: 'TIMEOUT' | 'CONNECTION';
      elapsedMs: number;
      /** Log-safe error code (e.g. ECONNRESET), never a message with content. */
      errorCode?: string;
    }
  | { kind: 'HTTP'; status: number; body: Buffer; elapsedMs: number };

export interface NphiesGatewayProvider {
  readonly environment: NphiesEnvironment;
  transmit(req: NphiesTransmitRequest): Promise<NphiesTransmitResult>;
  /**
   * Optional pre-flight: throws `NphiesTransportRefusedError` when a transmit could not even attempt a connection
   * (wrong environment, no credential, insecure or missing URL). The caller runs it BEFORE claiming the message, so a
   * refusal never changes the message state or the resend budget.
   */
  assertReady?(credential: NphiesClientCredential | undefined): void;
}

/** Why a transmit was refused before any socket was opened. */
export type TransportRefusal =
  | 'ENVIRONMENT_MISMATCH'
  | 'OBA_MODE_NOT_CONFIRMED'
  | 'INSECURE_URL'
  | 'URL_NOT_CONFIGURED'
  | 'NO_USABLE_CREDENTIAL'
  | 'TRANSMISSION_DISABLED';

export class NphiesTransportRefusedError extends Error {
  constructor(
    readonly refusal: TransportRefusal,
    detail?: string,
  ) {
    super(`NPHIES transmit refused: ${refusal}${detail ? ` (${detail})` : ''}`);
    this.name = 'NphiesTransportRefusedError';
  }
}

/** Injection token for the list of registered providers. */
export const NPHIES_GATEWAY_PROVIDERS = Symbol('NPHIES_GATEWAY_PROVIDERS');
