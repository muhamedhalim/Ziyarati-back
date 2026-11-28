import { createHash } from 'node:crypto';

import { Injectable } from '@nestjs/common';

import { ContractEntry, NPHIES_EVENTS } from '../fhir/nphies-contract.v2_7';
import { buildMessageBundle } from '../fhir/builders/message-bundle.builder';
import {
  NphiesGatewayProvider,
  NphiesTransmitRequest,
  NphiesTransmitResult,
} from './nphies-gateway.provider.interface';

/**
 * Simulated NPHIES (spec 020, task T059; contracts/nphies-gateway-provider.md "Simulated scenarios").
 * Development and tests only: the factory refuses to bind it when NODE_ENV=production. Every payload is
 * SYNTHETIC and built by the same `fhir/` builders; none is a copy of a real NPHIES sample (MISS-04).
 * Decision and error codes are synthetic placeholders until MISS-02. Responses are deterministic.
 */

export const SIMULATED_SCENARIOS = [
  'complete',
  'complete-immediate-with-decision',
  'queued',
  'partial',
  'partial-then-complete',
  'business-error',
  'operation-outcome-4xx',
  'timeout',
  'connection-reset',
  'duplicate-returns-stored',
  'queued-messages-tag',
  'large-claim-tag',
  'transient-error',
  'transient-error-repeat',
  'fatal-error',
  'cancel-response',
  'status-response',
  'task-error-output',
  'communication-request',
  'reconciliation-clean',
  'reconciliation-m1',
  'reconciliation-m2',
  'reconciliation-m3',
  'reconciliation-m4',
  'advanced-authorization',
] as const;
export type SimulatedScenario = (typeof SIMULATED_SCENARIOS)[number];

/** Synthetic placeholder URL of the decision extension (the real URL is PENDING MISS-02). */
export const SIMULATED_DECISION_EXTENSION_URL =
  'urn:ziyarati:simulated:adjudication-outcome';

const RESPONSE_EVENT: Record<string, ContractEntry> = {
  'eligibility-request': NPHIES_EVENTS.ELIGIBILITY_RESPONSE,
  'priorauth-request': NPHIES_EVENTS.PRIORAUTH_RESPONSE,
  'claim-request': NPHIES_EVENTS.CLAIM_RESPONSE,
  'status-check': NPHIES_EVENTS.STATUS_RESPONSE,
  'cancel-request': NPHIES_EVENTS.CANCEL_RESPONSE,
  'poll-request': NPHIES_EVENTS.POLL_RESPONSE,
  communication: NPHIES_EVENTS.ACKNOWLEDGEMENT,
  'payment-notice': NPHIES_EVENTS.ACKNOWLEDGEMENT,
};

const synthetic = (value: string): ContractEntry => ({
  value,
  section: 'simulated candidate',
  status: 'UNRESOLVED',
});

type Json = Record<string, any>;

/** A stable GUID derived from a seed, so every scenario response is deterministic. */
function detUuid(seed: string): string {
  const h = createHash('sha256').update(seed).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

@Injectable()
export class SimulatedNphiesGateway implements NphiesGatewayProvider {
  readonly environment = 'simulated' as const;

  private defaultScenario: SimulatedScenario = 'complete';
  private readonly perBundle = new Map<string, SimulatedScenario>();
  /** Stored first response per request bundle id (`duplicate-returns-stored`, `partial-then-complete`). */
  private readonly stored = new Map<string, NphiesTransmitResult>();
  private readonly attempts = new Map<string, number>();
  /** Every request seen, for assertions in tests. */
  readonly received: Array<{
    messageId: string;
    bundleId: string;
    sha: number;
  }> = [];

  setDefaultScenario(s: SimulatedScenario): void {
    this.defaultScenario = s;
  }

  /** Select the scenario for one request Bundle.id. */
  setScenario(bundleId: string, s: SimulatedScenario): void {
    this.perBundle.set(bundleId, s);
  }

  reset(): void {
    this.perBundle.clear();
    this.stored.clear();
    this.attempts.clear();
    this.received.length = 0;
    this.defaultScenario = 'complete';
  }

  async transmit(req: NphiesTransmitRequest): Promise<NphiesTransmitResult> {
    let doc: Json;
    try {
      doc = JSON.parse(req.body.toString('utf8'));
    } catch {
      return this.http(
        400,
        this.operationOutcome('invalid', 'SYNTH-UNPARSABLE'),
      );
    }
    const header: Json | undefined = doc?.entry?.[0]?.resource;
    const bundleId: string = String(doc?.id ?? '');
    const headerId: string = String(header?.id ?? '');
    const event: string = String(header?.eventCoding?.code ?? '');
    this.received.push({
      messageId: req.messageId,
      bundleId,
      sha: req.body.length,
    });

    const attempt = (this.attempts.get(bundleId) ?? 0) + 1;
    this.attempts.set(bundleId, attempt);

    const tagged = (Array.isArray(doc?.meta?.tag) ? doc.meta.tag : []).find(
      (t: Json) => typeof t?.code === 'string' && t.code.startsWith('sim:'),
    );
    const scenario: SimulatedScenario =
      (tagged?.code?.slice(4) as SimulatedScenario | undefined) ??
      this.perBundle.get(bundleId) ??
      this.defaultScenario;

    // A duplicate of an already answered request returns the stored response (V2.7 §6.7).
    if (
      scenario === 'duplicate-returns-stored' ||
      scenario === 'transient-error-repeat'
    ) {
      const first = this.stored.get(bundleId);
      if (first) return first;
    }

    const result = this.respond(
      scenario,
      req,
      doc,
      header,
      headerId,
      event,
      attempt,
    );
    if (
      result.kind === 'HTTP' &&
      (scenario === 'duplicate-returns-stored' ||
        scenario === 'transient-error-repeat')
    ) {
      this.stored.set(bundleId, result);
    }
    return result;
  }

  private respond(
    scenario: SimulatedScenario,
    req: NphiesTransmitRequest,
    _doc: Json,
    header: Json | undefined,
    headerId: string,
    event: string,
    attempt: number,
  ): NphiesTransmitResult {
    if (scenario === 'timeout') {
      return {
        kind: 'NO_RESPONSE',
        reason: 'TIMEOUT',
        elapsedMs: req.timeoutMs,
      };
    }
    if (scenario === 'connection-reset') {
      return {
        kind: 'NO_RESPONSE',
        reason: 'CONNECTION',
        elapsedMs: 1,
        errorCode: 'ECONNRESET',
      };
    }
    if (scenario === 'operation-outcome-4xx') {
      return this.http(400, this.operationOutcome('invalid', 'SYNTH-INVALID'));
    }

    const responseEvent = RESPONSE_EVENT[event];
    if (!responseEvent) {
      return this.http(
        400,
        this.operationOutcome('not-supported', 'SYNTH-EVENT'),
      );
    }

    const code: 'ok' | 'transient-error' | 'fatal-error' =
      scenario === 'transient-error' || scenario === 'transient-error-repeat'
        ? 'transient-error'
        : scenario === 'fatal-error' || scenario === 'business-error'
          ? 'fatal-error'
          : 'ok';

    const isEligibility = event === 'eligibility-request';
    const focusType = isEligibility
      ? 'CoverageEligibilityResponse'
      : 'ClaimResponse';
    const extra: Json[] = [];
    let focus: Json = { resourceType: focusType, outcome: 'complete' };
    let tags: Json[] = [];

    switch (scenario) {
      case 'queued':
        focus = { resourceType: focusType, outcome: 'queued' };
        break;
      case 'large-claim-tag':
        focus = { resourceType: focusType, outcome: 'queued' };
        tags = [{ code: 'large-claim' }];
        break;
      case 'queued-messages-tag':
        tags = [{ code: 'queued-messages' }];
        break;
      case 'partial':
        focus = { resourceType: focusType, outcome: 'partial' };
        break;
      case 'partial-then-complete':
        focus = {
          resourceType: focusType,
          outcome: attempt === 1 ? 'partial' : 'complete',
        };
        break;
      case 'complete-immediate-with-decision':
        focus = {
          resourceType: focusType,
          outcome: 'complete',
          extension: [
            {
              url: SIMULATED_DECISION_EXTENSION_URL,
              valueCodeableConcept: { coding: [{ code: 'SYNTH-APPROVED' }] },
            },
          ],
        };
        break;
      case 'business-error':
      case 'transient-error':
      case 'transient-error-repeat':
      case 'fatal-error':
        focus = { resourceType: focusType, outcome: 'error' };
        extra.push({
          resourceType: 'OperationOutcome',
          issue: [
            {
              severity: 'error',
              code: 'business-rule',
              details: { coding: [{ code: 'SYNTH-BUSINESS-ERROR' }] },
            },
          ],
        });
        break;
      case 'cancel-response':
        focus = { resourceType: 'Task', status: 'completed' };
        break;
      case 'status-response':
        focus = { resourceType: 'Task', status: 'in-progress' };
        break;
      case 'task-error-output':
        focus = {
          resourceType: 'Task',
          status: 'failed',
          output: [
            {
              valueCodeableConcept: { coding: [{ code: 'SYNTH-ADJ-ERROR-1' }] },
            },
          ],
        };
        break;
      case 'communication-request':
      case 'reconciliation-clean':
      case 'reconciliation-m1':
      case 'reconciliation-m2':
      case 'reconciliation-m3':
      case 'reconciliation-m4':
      case 'advanced-authorization':
        return this.pollWith(scenario, header, headerId);
      default:
        break;
    }

    return this.http(
      200,
      this.message(responseEvent, header, headerId, code, focus, extra, tags),
    );
  }

  /** A poll-response carrying one inbound message of the requested kind. */
  private pollWith(
    scenario: SimulatedScenario,
    header: Json | undefined,
    headerId: string,
  ): NphiesTransmitResult {
    const inbound: Record<string, { event: ContractEntry; focus: Json }> = {
      'communication-request': {
        event: NPHIES_EVENTS.COMMUNICATION_REQUEST,
        focus: { resourceType: 'CommunicationRequest', status: 'active' },
      },
      'advanced-authorization': {
        event: synthetic('advanced-authorization'),
        focus: { resourceType: 'ClaimResponse', outcome: 'complete' },
      },
    };
    const kind = scenario.startsWith('reconciliation')
      ? {
          event: NPHIES_EVENTS.PAYMENT_RECONCILIATION,
          focus: {
            resourceType: 'PaymentReconciliation',
            status: 'active',
            synthetic: { variant: scenario },
          },
        }
      : inbound[scenario];
    const inner = buildMessageBundle({
      environment: 'simulated',
      event: kind.event,
      senderLicence: 'SYNTH-PAYER-LICENCE',
      destinationLicence: String(
        header?.sender?.identifier?.value ?? 'SYNTH-PROVIDER-LICENCE',
      ),
      sourceEndpoint: 'https://simulated.test/payer',
      destinationEndpoint: 'https://simulated.test/provider',
      focus: { ...kind.focus, id: detUuid(headerId + ':in-focus') } as any,
      bundleId: detUuid(headerId + ':in-bundle'),
      messageHeaderId: detUuid(headerId + ':in-header'),
      timestamp: new Date('2026-01-01T00:00:00Z'),
    });
    const poll = this.message(
      NPHIES_EVENTS.POLL_RESPONSE,
      header,
      headerId,
      'ok',
      null,
      [inner.bundle as Json],
      [],
    );
    return this.http(200, poll);
  }

  private message(
    event: ContractEntry,
    request: Json | undefined,
    headerId: string,
    code: 'ok' | 'transient-error' | 'fatal-error',
    focus: Json | null,
    extra: Json[],
    tags: Json[],
  ): Buffer {
    const built = buildMessageBundle({
      environment: 'simulated',
      event,
      senderLicence: String(
        request?.destination?.[0]?.receiver?.identifier?.value ??
          'SYNTH-PAYER-LICENCE',
      ),
      destinationLicence: String(
        request?.sender?.identifier?.value ?? 'SYNTH-PROVIDER-LICENCE',
      ),
      sourceEndpoint: 'https://simulated.test/payer',
      destinationEndpoint: 'https://simulated.test/provider',
      focus: {
        ...(focus ?? {
          resourceType: 'Parameters',
          parameter: [{ name: 'synthetic', valueBoolean: true }],
        }),
        id: detUuid(headerId + ':focus'),
      } as any,
      resources: extra.map((r, i) => ({
        ...r,
        id: detUuid(headerId + ':x' + i),
      })) as any,
      respondsTo: { identifier: headerId, code },
      bundleId: detUuid(headerId + ':bundle'),
      messageHeaderId: detUuid(headerId + ':header'),
      // Deterministic: ids derive from the request, so an exact resend sees an identical body shape.
      timestamp: new Date('2026-01-01T00:00:00Z'),
    });
    const bundle =
      tags.length > 0
        ? { ...(built.bundle as Json), meta: { tag: tags } }
        : (built.bundle as Json);
    return Buffer.from(JSON.stringify(bundle), 'utf8');
  }

  private operationOutcome(code: string, detail: string): Buffer {
    return Buffer.from(
      JSON.stringify({
        resourceType: 'OperationOutcome',
        issue: [
          { severity: 'error', code, details: { coding: [{ code: detail }] } },
        ],
      }),
    );
  }

  private http(status: number, body: Buffer): NphiesTransmitResult {
    return { kind: 'HTTP', status, body, elapsedMs: 1 };
  }
}
