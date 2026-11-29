import { createHash } from 'node:crypto';

import {
  FhirResource,
  buildMessageBundle,
} from '../fhir/builders/message-bundle.builder';
import { NPHIES_EVENTS } from '../fhir/nphies-contract.v2_7';
import {
  NphiesGatewayProvider,
  NphiesTransmitRequest,
  NphiesTransmitResult,
} from '../transport/nphies-gateway.provider.interface';
import {
  SIMULATED_DECISION_EXTENSION_URL,
  SimulatedNphiesGateway,
} from '../transport/simulated-nphies.gateway';

/**
 * Representative ClaimResponse, Task and CommunicationRequest messages for the prior-authorization tests (spec 020,
 * Phase 4). V2.7 prints no sample response body (the portal samples are not part of the approved baseline, MISS-04), so
 * each message is built ONLY from what V2.7 or core FHIR R4 fixes: `ClaimResponse.outcome`, `preAuthRef`, `item.itemSequence`
 * with `adjudication.category` (benefit, tax, approved-quantity) and `amount` / `value`, the reason codes whose first two
 * letters are the rejection category (AD, CV, MN, SE, BE), and a message Bundle whose first entry is a MessageHeader that
 * carries `response.identifier`. Every code V2.7 does not print is a visibly synthetic value. Nothing here is a real
 * NPHIES payload.
 */

type Json = Record<string, unknown>;

/** A GUID derived from a seed, so every fixture is deterministic. */
export function guid(seed: string): string {
  const h = createHash('sha256').update(seed).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

export interface ClaimResponseFixture {
  outcome: 'queued' | 'partial' | 'complete' | 'error';
  /** The synthetic decision code the simulator prints, or any other string for an unknown code. Read only when complete. */
  decision?: string;
  preAuthRef?: string;
  /** Item sequences the response answers. Default: none. */
  itemSequences?: number[];
  /** Categories left out of every item, to build an incomplete response. */
  omit?: Array<'benefit' | 'tax' | 'approved-quantity'>;
  /** Reason codes put on the benefit line of the first answered item. */
  reasonCodes?: string[];
  responseCode?: 'ok' | 'transient-error' | 'fatal-error';
  /** Distinguishes two responses to the same request (a queued answer and the poll result). */
  seed?: string;
  responseIdentifier?: string;
  /** A coded error detail, for `outcome = error`. */
  errorCode?: string;
  /** Raw tag to carry (large-claim, queued-messages). */
  tags?: string[];
  /** The answer to a CLAIM (event claim-response) rather than to a prior authorization. */
  forClaim?: boolean;
}

const cat = (code: string) => ({ coding: [{ code }] });

export function claimResponseBundle(
  requestHeaderId: string,
  o: ClaimResponseFixture,
): Buffer {
  const seed = `${requestHeaderId}:${o.seed ?? 'sync'}`;
  const omit = new Set(o.omit ?? []);
  const items = (o.itemSequences ?? []).map((seq, idx) => ({
    itemSequence: seq,
    adjudication: [
      ...(omit.has('benefit')
        ? []
        : [
            {
              category: cat('benefit'),
              amount: { value: 80, currency: 'SAR' },
              ...(idx === 0 && o.reasonCodes?.length
                ? {
                    reason: {
                      coding: o.reasonCodes.map((code) => ({ code })),
                    },
                  }
                : {}),
            },
          ]),
      ...(omit.has('tax')
        ? []
        : [{ category: cat('tax'), amount: { value: 12, currency: 'SAR' } }]),
      ...(omit.has('approved-quantity')
        ? []
        : [{ category: cat('approved-quantity'), value: 1 }]),
    ],
  }));
  const focus: FhirResource = {
    resourceType: 'ClaimResponse',
    status: 'active',
    outcome: o.outcome,
    ...(o.preAuthRef ? { preAuthRef: o.preAuthRef } : {}),
    identifier: [
      {
        system: 'urn:ziyarati:simulated:response-identifier',
        value: o.responseIdentifier ?? `RESP-${guid(seed).slice(0, 12)}`,
      },
    ],
    ...(o.decision
      ? {
          extension: [
            {
              url: SIMULATED_DECISION_EXTENSION_URL,
              valueCodeableConcept: { coding: [{ code: o.decision }] },
            },
          ],
        }
      : {}),
    ...(items.length ? { item: items } : {}),
  };
  const extra: Json[] =
    o.outcome === 'error'
      ? [
          {
            resourceType: 'OperationOutcome',
            issue: [
              {
                severity: 'error',
                code: 'business-rule',
                details: {
                  coding: [{ code: o.errorCode ?? 'SYNTH-BUSINESS-ERROR' }],
                },
              },
            ],
          },
        ]
      : [];
  const built = buildMessageBundle({
    environment: 'simulated',
    event: o.forClaim
      ? NPHIES_EVENTS.CLAIM_RESPONSE
      : NPHIES_EVENTS.PRIORAUTH_RESPONSE,
    senderLicence: 'SYNTH-PAYER-LICENCE',
    destinationLicence: 'SYNTH-PROVIDER-LICENCE',
    sourceEndpoint: 'https://simulated.test/payer',
    destinationEndpoint: 'https://simulated.test/provider',
    focus: { ...focus, id: guid(`${seed}:focus`) },
    resources: extra.map((r, i) => ({
      ...r,
      id: guid(`${seed}:x${i}`),
    })) as never,
    respondsTo: { identifier: requestHeaderId, code: o.responseCode ?? 'ok' },
    bundleId: guid(`${seed}:bundle`),
    messageHeaderId: guid(`${seed}:header`),
    timestamp: new Date('2026-01-01T00:00:00Z'),
  });
  const bundle =
    o.tags && o.tags.length
      ? {
          ...(built.bundle as Json),
          meta: { tag: o.tags.map((code) => ({ code })) },
        }
      : built.bundle;
  return Buffer.from(JSON.stringify(bundle), 'utf8');
}

export function taskResponseBundle(
  requestHeaderId: string,
  o: { status: string; errorCodes?: string[]; seed?: string },
): Buffer {
  const seed = `${requestHeaderId}:task:${o.seed ?? 'sync'}`;
  const built = buildMessageBundle({
    environment: 'simulated',
    event: NPHIES_EVENTS.CANCEL_RESPONSE,
    senderLicence: 'SYNTH-PAYER-LICENCE',
    destinationLicence: 'SYNTH-PROVIDER-LICENCE',
    sourceEndpoint: 'https://simulated.test/payer',
    destinationEndpoint: 'https://simulated.test/provider',
    focus: {
      resourceType: 'Task',
      id: guid(`${seed}:focus`),
      status: o.status,
      ...(o.errorCodes?.length
        ? {
            output: o.errorCodes.map((code) => ({
              type: { coding: [{ code: 'error' }] },
              valueCodeableConcept: { coding: [{ code }] },
            })),
          }
        : {}),
    },
    respondsTo: { identifier: requestHeaderId, code: 'ok' },
    bundleId: guid(`${seed}:bundle`),
    messageHeaderId: guid(`${seed}:header`),
    timestamp: new Date('2026-01-01T00:00:00Z'),
  });
  return Buffer.from(JSON.stringify(built.bundle), 'utf8');
}

export function communicationRequestBundle(o: {
  about: { system: string; value: string };
  seed: string;
}): Buffer {
  const built = buildMessageBundle({
    environment: 'simulated',
    event: NPHIES_EVENTS.COMMUNICATION_REQUEST,
    senderLicence: 'SYNTH-PAYER-LICENCE',
    destinationLicence: 'SYNTH-PROVIDER-LICENCE',
    sourceEndpoint: 'https://simulated.test/payer',
    destinationEndpoint: 'https://simulated.test/provider',
    focus: {
      resourceType: 'CommunicationRequest',
      id: guid(`${o.seed}:focus`),
      status: 'active',
      about: [{ identifier: o.about }],
    },
    bundleId: guid(`${o.seed}:bundle`),
    messageHeaderId: guid(`${o.seed}:header`),
    timestamp: new Date('2026-01-01T00:00:00Z'),
  });
  return Buffer.from(JSON.stringify(built.bundle), 'utf8');
}

/** What the scripted gateway answers for one request. */
export type ScriptedAnswer =
  | { kind: 'NO_RESPONSE' }
  | {
      kind: 'BODY';
      status?: number;
      body: (requestHeaderId: string) => Buffer;
    };

/**
 * A gateway that answers each request from a script keyed by the event code of the request, in order; an event with no
 * script left falls through to the real `SimulatedNphiesGateway`. It records every body it received.
 */
export class ScriptedGateway implements NphiesGatewayProvider {
  readonly environment = 'simulated' as const;
  readonly received: Array<{ event: string; body: Buffer }> = [];
  private readonly scripts = new Map<string, ScriptedAnswer[]>();
  private readonly fallback = new SimulatedNphiesGateway();

  script(event: string, ...answers: ScriptedAnswer[]): void {
    this.scripts.set(event, [...(this.scripts.get(event) ?? []), ...answers]);
  }

  reset(): void {
    this.scripts.clear();
    this.received.length = 0;
    this.fallback.reset();
  }

  async transmit(req: NphiesTransmitRequest): Promise<NphiesTransmitResult> {
    const doc = JSON.parse(req.body.toString('utf8'));
    const header = doc.entry[0].resource;
    const event: string = header.eventCoding.code;
    this.received.push({ event, body: Buffer.from(req.body) });
    const next = this.scripts.get(event)?.shift();
    if (!next) return this.fallback.transmit(req);
    if (next.kind === 'NO_RESPONSE') {
      return {
        kind: 'NO_RESPONSE',
        reason: 'TIMEOUT',
        elapsedMs: req.timeoutMs,
      };
    }
    return {
      kind: 'HTTP',
      status: next.status ?? 200,
      body: next.body(header.id),
      elapsedMs: 1,
    };
  }
}
