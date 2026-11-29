import { randomUUID } from 'node:crypto';

import {
  ContractEnvironment,
  NPHIES_EVENTS,
  NPHIES_IDENTIFIER_SYSTEMS,
  usable,
} from '../nphies-contract.v2_7';
import {
  SerializationError,
  completeDate,
  dateTimeWithZone,
  identifier,
} from '../serialization';
import {
  BuiltMessage,
  FhirResource,
  buildMessageBundle,
} from './message-bundle.builder';
import {
  buildCoverage,
  buildOrganization,
  buildPatient,
} from './referenced-resources.builder';

/**
 * Structural CoverageEligibilityRequest builder (spec 020, task T097; V2.7 §7.1 Table 36, §6.2.5 Tables 8-9, §9.1).
 *
 * "Structural" means only what V2.7 or core FHIR R4 fixes is emitted: the purpose, the references between the
 * resources, the identifiers and the dates. Profile-specific elements, `meta.profile`, extensions and any NPHIES
 * terminology are NOT emitted: they come with the Profiles Excel and the code files (MISS-01, MISS-02; task T102).
 * Pure: no I/O, no logging, the input is a snapshot. The bundle is checked by the outbound validator (T076) when the
 * ledger persists it, and `oba` is refused by the bundle builder until T063.
 */

/** V2.7 §7.1 Table 36. These three are also the core FHIR R4 `eligibilityrequest-purpose` codes. */
export const ELIGIBILITY_PURPOSES = [
  'discovery',
  'validation',
  'benefits',
] as const;
export type EligibilityPurpose = (typeof ELIGIBILITY_PURPOSES)[number];

export interface EligibilityRequestInput {
  environment: ContractEnvironment;
  purpose: EligibilityPurpose;
  /** The provider licence of the sender (§6.2.12). */
  senderLicence: string;
  /** The payer licence. */
  payerLicence: string;
  sourceEndpoint: string;
  destinationEndpoint: string;
  /** YYYY-MM-DD, the date the service is expected. */
  servicedDate: string;
  /** With a time zone. Defaults to the message timestamp. */
  created?: string;
  patient: {
    /** The identity number and its identifier value; both are required by FHIR identifier rules. */
    identifierValue: string;
    /** YYYY-MM-DD when known. */
    birthDate?: string;
  };
  /** Required for `validation` and `benefits`; absent for `discovery`. */
  coverage?: {
    memberId: string;
  };
  /** Deterministic ids so a retried idempotency key rebuilds the same message. All GUIDs. */
  ids?: {
    bundleId?: string;
    messageHeaderId?: string;
    requestId?: string;
    patientId?: string;
    providerId?: string;
    insurerId?: string;
    coverageId?: string;
  };
  timestamp?: Date;
}

const urn = (id: string): string => `urn:uuid:${id}`;

export function buildEligibilityRequest(
  input: EligibilityRequestInput,
): BuiltMessage {
  if (!ELIGIBILITY_PURPOSES.includes(input.purpose)) {
    throw new SerializationError(
      'purpose',
      'discovery, validation or benefits is required (V2.7 §7.1 Table 36)',
    );
  }
  const needsCoverage = input.purpose !== 'discovery';
  if (needsCoverage && !input.coverage) {
    throw new SerializationError(
      'coverage',
      `a coverage is required for the "${input.purpose}" purpose`,
    );
  }
  if (!needsCoverage && input.coverage) {
    throw new SerializationError(
      'coverage',
      'a discovery request carries no coverage',
    );
  }

  const ids = {
    requestId: input.ids?.requestId ?? randomUUID(),
    patientId: input.ids?.patientId ?? randomUUID(),
    providerId: input.ids?.providerId ?? randomUUID(),
    insurerId: input.ids?.insurerId ?? randomUUID(),
    coverageId: input.ids?.coverageId ?? randomUUID(),
  };
  const providerSystem = usable(
    NPHIES_IDENTIFIER_SYSTEMS.PROVIDER_LICENSE,
    input.environment,
  );
  const payerSystem = usable(
    NPHIES_IDENTIFIER_SYSTEMS.PAYER_LICENSE,
    input.environment,
  );
  const patientSystem = usable(
    NPHIES_IDENTIFIER_SYSTEMS.PATIENT_IDENTIFIER,
    input.environment,
  );

  const provider = buildOrganization({
    id: ids.providerId,
    identifiers: [identifier(providerSystem, input.senderLicence)],
  });
  const insurer = buildOrganization({
    id: ids.insurerId,
    identifiers: [identifier(payerSystem, input.payerLicence)],
  });
  const patient = buildPatient({
    id: ids.patientId,
    identifiers: [identifier(patientSystem, input.patient.identifierValue)],
    birthDate: input.patient.birthDate,
  });

  const resources: FhirResource[] = [provider, insurer, patient];
  if (needsCoverage && input.coverage) {
    const memberSystem = usable(
      NPHIES_IDENTIFIER_SYSTEMS.COVERAGE_MEMBER_ID,
      input.environment,
    );
    resources.push(
      buildCoverage({
        id: ids.coverageId,
        identifiers: [identifier(memberSystem, input.coverage.memberId)],
        beneficiaryRef: urn(ids.patientId),
        payorRef: urn(ids.insurerId),
        // The coverage under check is, by definition, the one the clinic believes active.
        status: 'active',
      }),
    );
  }

  const timestamp = input.timestamp ?? new Date();
  const request: FhirResource = {
    resourceType: 'CoverageEligibilityRequest',
    id: ids.requestId,
    status: 'active',
    purpose: [input.purpose],
    patient: { reference: urn(ids.patientId) },
    created: dateTimeWithZone(input.created ?? timestamp.toISOString()),
    servicedDate: completeDate(input.servicedDate),
    insurer: { reference: urn(ids.insurerId) },
    provider: { reference: urn(ids.providerId) },
    ...(needsCoverage
      ? { insurance: [{ coverage: { reference: urn(ids.coverageId) } }] }
      : {}),
  };

  return buildMessageBundle({
    environment: input.environment,
    event: NPHIES_EVENTS.ELIGIBILITY_REQUEST,
    senderLicence: input.senderLicence,
    destinationLicence: input.payerLicence,
    sourceEndpoint: input.sourceEndpoint,
    destinationEndpoint: input.destinationEndpoint,
    focus: request,
    resources,
    bundleId: input.ids?.bundleId,
    messageHeaderId: input.ids?.messageHeaderId,
    timestamp,
  });
}
