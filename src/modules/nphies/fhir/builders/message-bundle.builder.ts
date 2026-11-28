import { randomUUID } from 'node:crypto';

import {
  ContractEntry,
  ContractEnvironment,
  NPHIES_EVENT_CODE_SYSTEM,
  NPHIES_IDENTIFIER_SYSTEMS,
  usable,
} from '../nphies-contract.v2_7';
import {
  SerializationError,
  identifier,
  stripEmpty,
  toBytes,
  toInstant,
} from '../serialization';

/** Visibly synthetic event system used only in `simulated`; the real URI is UNRESOLVED (OQ-FHIR-03). */
export const SIMULATED_EVENT_SYSTEM = 'urn:ziyarati:simulated:message-events';

const GUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface FhirResource {
  resourceType: string;
  id?: string;
  [k: string]: unknown;
}

export interface MessageBundleInput {
  environment: ContractEnvironment;
  /** One of `NPHIES_EVENTS.*`. */
  event: ContractEntry;
  /** The provider licence of the sender (§6.2.12). In `production` the HCP licence, never the vendor CR. */
  senderLicence: string;
  /** The payer licence (§6.2.12 rows 5-6). */
  destinationLicence: string;
  /** Endpoint strings carried in the header (`source.endpoint`, `destination.endpoint`). */
  sourceEndpoint: string;
  destinationEndpoint: string;
  /** The focal resource (§6.2.8). It gets an id when it has none. */
  focus: FhirResource;
  /** The other resources of the message (§6.2.5), in order. */
  resources?: FhirResource[];
  /** When this is a response, the MessageHeader.id being answered (§6.2.13). Used by the simulator. */
  respondsTo?: {
    identifier: string;
    code: 'ok' | 'transient-error' | 'fatal-error';
  };
  /** Generated when omitted. A resend reuses the stored ones, so a caller never regenerates them. */
  bundleId?: string;
  messageHeaderId?: string;
  timestamp?: Date;
}

export interface BuiltMessage {
  bundle: Record<string, unknown>;
  /** The exact bytes to persist, hash and send. */
  bytes: Buffer;
  bundleId: string;
  messageHeaderId: string;
  focusId: string;
}

function assertGuid(value: string, label: string): string {
  if (!GUID_RE.test(value)) {
    throw new SerializationError(label, 'a GUID is required (V2.7 §6.2.11)');
  }
  return value;
}

const urn = (id: string): string => `urn:uuid:${id}`;

/**
 * Builds the message Bundle of V2.7 §6.2.11-§6.2.12 (task T071): `type=message`, MessageHeader first,
 * GUID ids, a timestamp with a zone, `fullUrl` on every entry. Pure: no I/O, no logging of content.
 *
 * `meta.profile` is deliberately not emitted: its version suffix is UNRESOLVED (T072, OQ-FHIR-02).
 * An `oba` message is refused: the sender identity is not assumed until NPHIES confirms it (T063).
 */
export function buildMessageBundle(input: MessageBundleInput): BuiltMessage {
  if (input.environment === 'oba') {
    throw new SerializationError(
      'sender',
      'the OBA sender identity is not confirmed (OQ-ID-01, task T063); an OBA message is not built',
    );
  }
  const eventCode = usable(input.event, input.environment);
  const eventSystem =
    input.environment === 'simulated'
      ? SIMULATED_EVENT_SYSTEM
      : usable(NPHIES_EVENT_CODE_SYSTEM, input.environment);
  const providerSystem = usable(
    NPHIES_IDENTIFIER_SYSTEMS.PROVIDER_LICENSE,
    input.environment,
  );
  const payerSystem = usable(
    NPHIES_IDENTIFIER_SYSTEMS.PAYER_LICENSE,
    input.environment,
  );

  const bundleId = assertGuid(input.bundleId ?? randomUUID(), 'Bundle.id');
  const messageHeaderId = assertGuid(
    input.messageHeaderId ?? randomUUID(),
    'MessageHeader.id',
  );
  const focusId = assertGuid(input.focus.id ?? randomUUID(), 'focus.id');
  const focus: FhirResource = { ...input.focus, id: focusId };

  const others = (input.resources ?? []).map((r) => ({
    ...r,
    id: assertGuid(r.id ?? randomUUID(), `${r.resourceType}.id`),
  }));

  const header: Record<string, unknown> = {
    resourceType: 'MessageHeader',
    id: messageHeaderId,
    eventCoding: { system: eventSystem, code: eventCode },
    destination: [
      {
        endpoint: input.destinationEndpoint,
        receiver: {
          type: 'Organization',
          identifier: identifier(payerSystem, input.destinationLicence),
        },
      },
    ],
    sender: {
      type: 'Organization',
      identifier: identifier(providerSystem, input.senderLicence),
    },
    source: { endpoint: input.sourceEndpoint },
    focus: [{ reference: urn(focusId) }],
    ...(input.respondsTo
      ? {
          response: {
            identifier: assertGuid(
              input.respondsTo.identifier,
              'MessageHeader.response.identifier',
            ),
            code: input.respondsTo.code,
          },
        }
      : {}),
  };

  const entries = [
    { fullUrl: urn(messageHeaderId), resource: header },
    { fullUrl: urn(focusId), resource: focus },
    ...others.map((r) => ({ fullUrl: urn(r.id), resource: r })),
  ];

  const raw = {
    resourceType: 'Bundle',
    id: bundleId,
    type: 'message',
    timestamp: toInstant(input.timestamp ?? new Date()),
    entry: entries,
  };
  // The returned object is exactly what the bytes encode: no empty or null element (V2.7 §3.1).
  const bundle = stripEmpty(raw) as Record<string, unknown>;

  return {
    bundle,
    bytes: toBytes(bundle),
    bundleId,
    messageHeaderId,
    focusId,
  };
}
