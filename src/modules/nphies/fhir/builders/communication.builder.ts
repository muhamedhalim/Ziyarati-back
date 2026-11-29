import { randomUUID } from 'node:crypto';

import {
  ContractEnvironment,
  NPHIES_ATTACHMENT,
  NPHIES_EVENTS,
  NPHIES_IDENTIFIER_SYSTEMS,
  usable,
} from '../nphies-contract.v2_7';
import {
  SerializationError,
  dateTimeWithZone,
  identifier,
} from '../serialization';
import {
  BuiltMessage,
  FhirResource,
  buildMessageBundle,
} from './message-bundle.builder';
import { buildOrganization } from './referenced-resources.builder';

/**
 * Structural outbound Communication builder (spec 020, tasks T152, T153; V2.7 §7.4.2.3, §7.5, §9.12; TXN-CHK015/024/044).
 *
 * A Communication answers a payer's CommunicationRequest, or is sent by the provider about a claim or authorization
 * (including one already ADJUDICATED, a partial approval; §7.4.2.3). It carries free text and/or attachments. Only core FHIR
 * R4 elements are used (`identifier`, `status`, `about`, `inResponseTo`, `sent`, `sender`, `recipient`, `payload`). The
 * attachment rules of V2.7 §3.4.1 are applied (T154): only PDF and JPEG, a title of at most 250 characters, a creation
 * date-time, inline base64 `data` (no `size`, which the IG asks for only with a `url`). The IG states no size limit and the
 * Communication.payload layout is in the Profiles Excel (MISS-01), so those stay planning values and a simulator candidate. The
 * caller has already validated the bytes against the storage policy (T153). Pure: no I/O.
 */

export interface CommunicationAttachmentInput {
  contentType: string;
  title: string;
  /** Base64 of the exact bytes. */
  dataBase64: string;
  /** Byte length of the decoded data (used for validation only; not emitted, V2.7 §3.4.1). */
  size: number;
  /** When the attachment content was first created (V2.7 §3.4.1 item 8, required). Defaults to the message time. */
  creation?: Date;
}

export interface CommunicationInput {
  environment: ContractEnvironment;
  senderLicence: string;
  payerLicence: string;
  sourceEndpoint: string;
  destinationEndpoint: string;
  identifier: { system: string; value: string };
  /** The business identifier of the claim or authorization the message is about. */
  about: { system: string; value: string };
  /** The business identifier of the CommunicationRequest being answered, when it is an answer. */
  inResponseTo?: { system: string; value: string };
  text?: string;
  attachments?: CommunicationAttachmentInput[];
  ids?: {
    bundleId?: string;
    messageHeaderId?: string;
    communicationId?: string;
    providerId?: string;
    insurerId?: string;
  };
  timestamp?: Date;
}

export const COMMUNICATION_MAX_TEXT = 2000;
export const COMMUNICATION_MAX_ATTACHMENTS = 5;

const urn = (id: string): string => `urn:uuid:${id}`;

export function buildCommunication(input: CommunicationInput): BuiltMessage {
  const attachments = input.attachments ?? [];
  const text = input.text?.trim();
  if (!text && attachments.length === 0) {
    throw new SerializationError(
      'Communication.payload',
      'a Communication needs text or an attachment',
    );
  }
  if (text && text.length > COMMUNICATION_MAX_TEXT) {
    throw new SerializationError(
      'Communication.payload',
      `text is at most ${COMMUNICATION_MAX_TEXT} characters`,
    );
  }
  if (attachments.length > COMMUNICATION_MAX_ATTACHMENTS) {
    throw new SerializationError(
      'Communication.payload',
      `at most ${COMMUNICATION_MAX_ATTACHMENTS} attachments`,
    );
  }
  for (const a of attachments) {
    if (
      ![
        NPHIES_ATTACHMENT.MIME_PDF.value,
        NPHIES_ATTACHMENT.MIME_JPEG.value,
      ].includes(a.contentType)
    ) {
      throw new SerializationError(
        'Communication.payload',
        'an attachment is application/pdf or image/jpeg (V2.7 §3.4.1)',
      );
    }
    if (a.title.length > Number(NPHIES_ATTACHMENT.TITLE_MAX_LENGTH.value)) {
      throw new SerializationError(
        'Communication.payload',
        'an attachment title is at most 250 characters (V2.7 §3.3.1)',
      );
    }
    if (!a.title || !a.dataBase64 || !a.contentType || !(a.size > 0)) {
      throw new SerializationError(
        'Communication.payload',
        'an attachment needs a title, a content type and its data',
      );
    }
  }
  const ids = {
    communicationId: input.ids?.communicationId ?? randomUUID(),
    providerId: input.ids?.providerId ?? randomUUID(),
    insurerId: input.ids?.insurerId ?? randomUUID(),
  };
  const timestamp = input.timestamp ?? new Date();
  const provider = buildOrganization({
    id: ids.providerId,
    identifiers: [
      identifier(
        usable(NPHIES_IDENTIFIER_SYSTEMS.PROVIDER_LICENSE, input.environment),
        input.senderLicence,
      ),
    ],
  });
  const insurer = buildOrganization({
    id: ids.insurerId,
    identifiers: [
      identifier(
        usable(NPHIES_IDENTIFIER_SYSTEMS.PAYER_LICENSE, input.environment),
        input.payerLicence,
      ),
    ],
  });
  const communication: FhirResource = {
    resourceType: 'Communication',
    id: ids.communicationId,
    identifier: [identifier(input.identifier.system, input.identifier.value)],
    status: 'completed',
    about: [{ identifier: identifier(input.about.system, input.about.value) }],
    ...(input.inResponseTo
      ? {
          inResponseTo: [
            {
              identifier: identifier(
                input.inResponseTo.system,
                input.inResponseTo.value,
              ),
            },
          ],
        }
      : {}),
    sent: dateTimeWithZone(timestamp.toISOString()),
    sender: { reference: urn(ids.providerId) },
    recipient: [{ reference: urn(ids.insurerId) }],
    payload: [
      ...(text ? [{ contentString: text }] : []),
      ...attachments.map((a) => ({
        contentAttachment: {
          contentType: a.contentType,
          title: a.title,
          data: a.dataBase64,
          creation: dateTimeWithZone((a.creation ?? timestamp).toISOString()),
        },
      })),
    ],
  } as FhirResource;
  return buildMessageBundle({
    environment: input.environment,
    event: NPHIES_EVENTS.COMMUNICATION,
    senderLicence: input.senderLicence,
    destinationLicence: input.payerLicence,
    sourceEndpoint: input.sourceEndpoint,
    destinationEndpoint: input.destinationEndpoint,
    focus: communication,
    resources: [provider, insurer],
    bundleId: input.ids?.bundleId,
    messageHeaderId: input.ids?.messageHeaderId,
    timestamp,
  });
}
