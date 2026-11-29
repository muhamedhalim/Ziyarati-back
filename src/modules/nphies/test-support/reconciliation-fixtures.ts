import { createHash } from 'node:crypto';

import {
  FhirResource,
  buildMessageBundle,
} from '../fhir/builders/message-bundle.builder';
import { NPHIES_EVENTS, ContractEntry } from '../fhir/nphies-contract.v2_7';

/**
 * SYNTHETIC inbound messages for the Phase 6 specs (payment reconciliation, communication request, a poll response that
 * carries messages). They are built by the same `fhir/` builders, answer nothing real, and contain no patient data
 * (MISS-04: no NPHIES sample body is copied).
 */

const guid = (seed: string): string => {
  const h = createHash('sha256').update(seed).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
};

export interface ReconciliationFixture {
  seed: string;
  paymentIdentifier?: string | null;
  paymentDate?: string;
  amount: number;
  currency?: string;
  details: Array<{
    claimIdentifier: { system: string; value: string } | null;
    amount: number;
    currency?: string;
    fees?: Array<{ component: string; amount: number }>;
  }>;
  /** `MessageHeader.response.identifier`, to answer something of ours. */
  respondsTo?: string;
  /** The payer licence in the header sender; the service finds the payer by it. */
  payerLicence?: string;
}

export function reconciliationBundle(o: ReconciliationFixture): {
  bytes: Buffer;
  bundleId: string;
  messageHeaderId: string;
} {
  const focus: FhirResource = {
    resourceType: 'PaymentReconciliation',
    status: 'active',
    ...(o.paymentIdentifier === null
      ? {}
      : {
          paymentIdentifier: {
            system: 'urn:ziyarati:simulated:payment-identifier',
            value: o.paymentIdentifier ?? `PAY-${guid(o.seed).slice(0, 10)}`,
          },
        }),
    paymentDate: o.paymentDate ?? '2027-03-10',
    paymentAmount: { value: o.amount, currency: o.currency ?? 'SAR' },
    detail: o.details.map((d) => ({
      ...(d.claimIdentifier
        ? { request: { identifier: d.claimIdentifier } }
        : {}),
      amount: { value: d.amount, currency: d.currency ?? o.currency ?? 'SAR' },
      ...(d.fees?.length
        ? {
            extension: d.fees.map((f) => ({
              url: `urn:ziyarati:simulated:extension/${f.component}`,
              valueMoney: { value: f.amount, currency: o.currency ?? 'SAR' },
            })),
          }
        : {}),
    })),
  } as FhirResource;
  const built = buildMessageBundle({
    environment: 'simulated',
    event: NPHIES_EVENTS.PAYMENT_RECONCILIATION,
    senderLicence: o.payerLicence ?? 'SYNTH-PAYER-LICENCE',
    destinationLicence: 'SYNTH-PROVIDER-LICENCE',
    sourceEndpoint: 'https://simulated.test/payer',
    destinationEndpoint: 'https://simulated.test/provider',
    focus: { ...focus, id: guid(`${o.seed}:focus`) } as FhirResource,
    bundleId: guid(`${o.seed}:bundle`),
    messageHeaderId: guid(`${o.seed}:header`),
    timestamp: new Date('2027-03-10T08:00:00Z'),
    ...(o.respondsTo
      ? { respondsTo: { identifier: o.respondsTo, code: 'ok' as const } }
      : {}),
  });
  return {
    bytes: built.bytes,
    bundleId: built.bundleId,
    messageHeaderId: built.messageHeaderId,
  };
}

export function communicationRequestBundle(o: {
  seed: string;
  about: { system: string; value: string };
}): { bytes: Buffer; bundleId: string; messageHeaderId: string } {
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
    } as FhirResource,
    bundleId: guid(`${o.seed}:bundle`),
    messageHeaderId: guid(`${o.seed}:header`),
    timestamp: new Date('2027-03-10T08:00:00Z'),
  });
  return {
    bytes: built.bytes,
    bundleId: built.bundleId,
    messageHeaderId: built.messageHeaderId,
  };
}

/** A message of any event code with a minimal focal resource (used for the quarantine of out-of-scope types). */
export function genericInboundBundle(o: {
  seed: string;
  event: ContractEntry;
  focusType: string;
}): { bytes: Buffer; bundleId: string; messageHeaderId: string } {
  const built = buildMessageBundle({
    environment: 'simulated',
    event: o.event,
    senderLicence: 'SYNTH-PAYER-LICENCE',
    destinationLicence: 'SYNTH-PROVIDER-LICENCE',
    sourceEndpoint: 'https://simulated.test/payer',
    destinationEndpoint: 'https://simulated.test/provider',
    focus: {
      resourceType: o.focusType,
      id: guid(`${o.seed}:focus`),
      status: 'active',
    } as FhirResource,
    bundleId: guid(`${o.seed}:bundle`),
    messageHeaderId: guid(`${o.seed}:header`),
    timestamp: new Date('2027-03-10T08:00:00Z'),
  });
  return {
    bytes: built.bytes,
    bundleId: built.bundleId,
    messageHeaderId: built.messageHeaderId,
  };
}

/** A poll-response message that carries the given inner message bundles as entries (the simulator's shape). */
export function pollResponseBundle(
  requestHeaderId: string,
  inner: Array<Record<string, unknown>>,
  seed = 'poll',
): Buffer {
  const built = buildMessageBundle({
    environment: 'simulated',
    event: NPHIES_EVENTS.POLL_RESPONSE,
    senderLicence: 'SYNTH-PAYER-LICENCE',
    destinationLicence: 'SYNTH-PROVIDER-LICENCE',
    sourceEndpoint: 'https://simulated.test/payer',
    destinationEndpoint: 'https://simulated.test/provider',
    focus: {
      resourceType: 'Parameters',
      id: guid(`${seed}:${requestHeaderId}:focus`),
      parameter: [{ name: 'synthetic', valueBoolean: true }],
    } as FhirResource,
    resources: inner as unknown as FhirResource[],
    respondsTo: { identifier: requestHeaderId, code: 'ok' },
    bundleId: guid(`${seed}:${requestHeaderId}:bundle`),
    messageHeaderId: guid(`${seed}:${requestHeaderId}:header`),
    timestamp: new Date('2027-03-10T08:00:00Z'),
  });
  return built.bytes;
}

export const innerOf = (bytes: Buffer): Record<string, unknown> =>
  JSON.parse(bytes.toString('utf8'));
