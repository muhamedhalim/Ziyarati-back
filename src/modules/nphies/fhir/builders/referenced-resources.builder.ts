import { FhirResource } from './message-bundle.builder';
import {
  FhirIdentifier,
  completeDate,
  dateTimeWithZone,
} from '../serialization';

/**
 * Structural builders for the resources a message refers to (spec 020, task T074; V2.7 §6.2.5 Tables 8-9).
 *
 * Only structure that V2.7 or core FHIR R4 fixes is emitted: identifiers, references, the birth date, the
 * encounter class and period. Profile-specific elements (the Profiles Excel, MISS-01) are `PENDING` and are
 * NOT emitted. The input is a snapshot; nothing here reads the database.
 */

export interface PatientSnapshot {
  id?: string;
  identifiers: FhirIdentifier[];
  /** YYYY-MM-DD (complete date, §3.4). */
  birthDate?: string;
}

export function buildPatient(s: PatientSnapshot): FhirResource {
  return {
    resourceType: 'Patient',
    ...(s.id ? { id: s.id } : {}),
    identifier: s.identifiers,
    ...(s.birthDate ? { birthDate: completeDate(s.birthDate) } : {}),
  };
}

export interface OrganizationSnapshot {
  id?: string;
  /** The licence identifier of the provider or the payer. */
  identifiers: FhirIdentifier[];
}

export function buildOrganization(s: OrganizationSnapshot): FhirResource {
  return {
    resourceType: 'Organization',
    ...(s.id ? { id: s.id } : {}),
    identifier: s.identifiers,
  };
}

export interface PractitionerSnapshot {
  id?: string;
  identifiers: FhirIdentifier[];
}

export function buildPractitioner(s: PractitionerSnapshot): FhirResource {
  return {
    resourceType: 'Practitioner',
    ...(s.id ? { id: s.id } : {}),
    identifier: s.identifiers,
  };
}

export interface CoverageSnapshot {
  id?: string;
  identifiers: FhirIdentifier[];
  /** `urn:uuid:` reference of the Patient entry. */
  beneficiaryRef: string;
  /** `urn:uuid:` reference of the payer Organization entry. */
  payorRef: string;
  /** Caller-supplied core status code; never defaulted here. */
  status: string;
}

export function buildCoverage(s: CoverageSnapshot): FhirResource {
  return {
    resourceType: 'Coverage',
    ...(s.id ? { id: s.id } : {}),
    status: s.status,
    identifier: s.identifiers,
    beneficiary: { reference: s.beneficiaryRef },
    payor: [{ reference: s.payorRef }],
  };
}

export interface EncounterSnapshot {
  id?: string;
  status: string;
  /** Encounter class code. `EMER` is refused by the V2.7 conditional validator until D-EMER-01. */
  classCode: string;
  classSystem: string;
  patientRef: string;
  /** Start of the encounter, with a time zone. */
  periodStart: string;
}

export function buildEncounter(s: EncounterSnapshot): FhirResource {
  return {
    resourceType: 'Encounter',
    ...(s.id ? { id: s.id } : {}),
    status: s.status,
    class: { system: s.classSystem, code: s.classCode },
    subject: { reference: s.patientRef },
    period: { start: dateTimeWithZone(s.periodStart) },
  };
}
