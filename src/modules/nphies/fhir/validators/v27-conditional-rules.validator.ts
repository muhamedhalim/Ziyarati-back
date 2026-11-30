import { ValidationIssue } from './outbound-structural.validator';
import { NPHIES_EMERGENCY } from '../nphies-contract.v2_7';

/**
 * V2.7 conditional content rules as a structural validator (spec 020, task T077; R-34), one rule per
 * V2.7 statement. Where a rule depends on a code list that is PENDING (MISS-02) the list is a hook that
 * stays EMPTY until the official file is imported (T132): an empty list switches that rule off, it never
 * guesses a code.
 */

export interface V27Hooks {
  /** True for a Claim item that is a medication item. Default: none identified. */
  isMedicationItem: (item: Json) => boolean;
  /** SupportingInfo category code of an investigation result, or null while PENDING. */
  investigationResultCategory: string | null;
  /** Investigation codes meaning "Other" (text required) and those that require an attachment. */
  investigationOtherCodes: ReadonlySet<string>;
  investigationAttachmentCodes: ReadonlySet<string>;
  /** Diagnosis codes on the work-related / road-traffic-accident list, and the morphology list. */
  accidentDiagnosisCodes: ReadonlySet<string>;
  morphologyDiagnosisCodes: ReadonlySet<string>;
  /** SupportingInfo category code of morphology, or null while PENDING. */
  morphologyCategory: string | null;
  now: Date;
}

export const EMPTY_HOOKS: V27Hooks = {
  isMedicationItem: () => false,
  investigationResultCategory: null,
  investigationOtherCodes: new Set(),
  investigationAttachmentCodes: new Set(),
  accidentDiagnosisCodes: new Set(),
  morphologyDiagnosisCodes: new Set(),
  morphologyCategory: null,
  now: new Date(),
};

type Json = Record<string, any>;

const DAYS_SUPPLY = 'days-supply';
/**
 * The emergency codes come from the registry (the only place an NPHIES code may be written), so the validator always
 * recognises exactly what the Claim builder emits. `EMR` is UNRESOLVED since 2026-11-30 (EXT-15, OQ-TRM-05): if T095 changes
 * the literal, this rule follows it.
 */
const EMERGENCY_SUBTYPE = NPHIES_EMERGENCY.CLAIM_SUBTYPE_EMR.value as string;
const EMERGENCY_CLASS = NPHIES_EMERGENCY.ENCOUNTER_CLASS_EMER.value as string;

function resourcesOf(bundle: Json): Json[] {
  return (Array.isArray(bundle.entry) ? bundle.entry : [])
    .map((e: Json) => e?.resource)
    .filter(Boolean);
}

function collectReferences(
  value: unknown,
  path: string,
  out: Array<{ ref: string; path: string }>,
): void {
  if (Array.isArray(value)) {
    value.forEach((v, i) => collectReferences(v, `${path}[${i}]`, out));
  } else if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value as Json)) {
      if (k === 'reference' && typeof v === 'string')
        out.push({ ref: v, path: `${path}.reference` });
      else collectReferences(v, `${path}.${k}`, out);
    }
  }
}

function codeOf(cc: Json | undefined): string | null {
  const c = cc?.coding?.[0]?.code;
  return typeof c === 'string' ? c : null;
}

export function validateV27ConditionalRules(
  bundle: unknown,
  hooks: Partial<V27Hooks> = {},
): ValidationIssue[] {
  const h: V27Hooks = { ...EMPTY_HOOKS, now: new Date(), ...hooks };
  const issues: ValidationIssue[] = [];
  const add = (rule: string, section: string, path: string) =>
    issues.push({ rule, section, path });
  if (!bundle || typeof bundle !== 'object') return issues;
  const b = bundle as Json;
  const entries: Json[] = Array.isArray(b.entry) ? b.entry : [];
  const resources = resourcesOf(b);

  // 1. Every reference resolves inside the same Bundle (§9.1-§9.21).
  const known = new Set<string>();
  for (const e of entries) {
    if (typeof e.fullUrl === 'string') known.add(e.fullUrl);
    if (e.resource?.resourceType && e.resource?.id) {
      known.add(`${e.resource.resourceType}/${e.resource.id}`);
    }
  }
  entries.forEach((e, i) => {
    const refs: Array<{ ref: string; path: string }> = [];
    collectReferences(e.resource, `Bundle.entry[${i}]`, refs);
    for (const r of refs) {
      if (!known.has(r.ref))
        add('reference-resolves-in-bundle', 'V2.7 §9.1-§9.21', r.path);
    }
  });

  // 2. Patient.birthDate (§6.3.11).
  const patient = resources.find((r) => r.resourceType === 'Patient');
  const encounter = resources.find((r) => r.resourceType === 'Encounter');
  if (patient?.birthDate) {
    const birth = new Date(`${patient.birthDate}T00:00:00Z`);
    if (
      Number.isNaN(birth.getTime()) ||
      birth <= new Date('1900-01-01T00:00:00Z')
    ) {
      add('birthdate-after-1900', 'V2.7 §6.3.11', 'Patient.birthDate');
    } else {
      if (birth > h.now)
        add('birthdate-not-future', 'V2.7 §6.3.11', 'Patient.birthDate');
      const start = encounter?.period?.start
        ? new Date(encounter.period.start)
        : null;
      if (start && !Number.isNaN(start.getTime()) && birth > start) {
        add('birthdate-before-encounter', 'V2.7 §6.3.11', 'Patient.birthDate');
      }
    }
  }

  for (const claim of resources.filter((r) => r.resourceType === 'Claim')) {
    const supporting: Json[] = Array.isArray(claim.supportingInfo)
      ? claim.supportingInfo
      : [];
    const items: Json[] = Array.isArray(claim.item) ? claim.item : [];

    // 3. Days-supply on every medication item (§3.5).
    items.forEach((item, i) => {
      if (!h.isMedicationItem(item)) return;
      const links: number[] = Array.isArray(item.informationSequence)
        ? item.informationSequence
        : [];
      const has = supporting.some(
        (s) => links.includes(s.sequence) && codeOf(s.category) === DAYS_SUPPLY,
      );
      if (!has)
        add('days-supply-on-medication-item', 'V2.7 §3.5', `Claim.item[${i}]`);
    });

    // 4. Investigation result: text for "Other", attachment where the code requires one (§6.3.11).
    if (h.investigationResultCategory) {
      supporting.forEach((s, i) => {
        if (codeOf(s.category) !== h.investigationResultCategory) return;
        const code = codeOf(s.valueCodeableConcept) ?? codeOf(s.code);
        if (
          code &&
          h.investigationOtherCodes.has(code) &&
          !(s.valueString || s.valueCodeableConcept?.text)
        ) {
          add(
            'investigation-other-needs-text',
            'V2.7 §6.3.11',
            `Claim.supportingInfo[${i}]`,
          );
        }
        if (
          code &&
          h.investigationAttachmentCodes.has(code) &&
          !s.valueAttachment
        ) {
          add(
            'investigation-needs-attachment',
            'V2.7 §6.3.11',
            `Claim.supportingInfo[${i}]`,
          );
        }
      });
    }

    // 5. Accident and morphology (§6.3.12, §6.3.11), through the PENDING lists.
    const diagnoses: Json[] = Array.isArray(claim.diagnosis)
      ? claim.diagnosis
      : [];
    const diagCodes = diagnoses
      .map((d) => codeOf(d.diagnosisCodeableConcept))
      .filter((c): c is string => !!c);
    if (diagCodes.some((c) => h.accidentDiagnosisCodes.has(c))) {
      if (!claim.accident?.type || !claim.accident?.date) {
        add('accident-required', 'V2.7 §6.3.12', 'Claim.accident');
      }
    }
    if (
      h.morphologyCategory &&
      diagCodes.some((c) => h.morphologyDiagnosisCodes.has(c))
    ) {
      if (
        !supporting.some((s) => codeOf(s.category) === h.morphologyCategory)
      ) {
        add('morphology-required', 'V2.7 §6.3.11', 'Claim.supportingInfo');
      }
    }
  }

  // 6. Attachment: data or url, a title, and size when url is used (§3.1, §3.4.1).
  const attachments: Array<{ a: Json; path: string }> = [];
  const walk = (v: unknown, path: string) => {
    if (Array.isArray(v)) v.forEach((x, i) => walk(x, `${path}[${i}]`));
    else if (v && typeof v === 'object') {
      for (const [k, x] of Object.entries(v as Json)) {
        if (k === 'valueAttachment' && x && typeof x === 'object')
          attachments.push({ a: x as Json, path: `${path}.${k}` });
        else walk(x, `${path}.${k}`);
      }
    }
  };
  entries.forEach((e, i) => walk(e.resource, `Bundle.entry[${i}]`));
  for (const { a, path } of attachments) {
    if (!a.data && !a.url) add('attachment-data-or-url', 'V2.7 §3.1', path);
    if (!a.title) add('attachment-title', 'V2.7 §3.4.1', path);
    if (a.url && (a.size === undefined || a.size === null))
      add('attachment-size-with-url', 'V2.7 §3.4.1', path);
  }

  // 7. Emergency encounter, decision D-EMER-01 (T133; V2.7 §9.19). Only the rules V2.7 states: an EMER encounter goes
  //    with a Claim of subType EMR and the other way round; the period, the triage date and the emergency service start
  //    are given to the second. The Professional-only rule needs the claim type literal, which is a registry candidate,
  //    so the builder enforces it; no coded emergency field exists (T134).
  const emergencyClaims = resources.filter(
    (r) =>
      r.resourceType === 'Claim' && codeOf(r.subType) === EMERGENCY_SUBTYPE,
  );
  const SECONDS = /T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/;
  let sawEmergencyEncounter = false;
  entries.forEach((e, i) => {
    const enc = e.resource;
    if (
      enc?.resourceType !== 'Encounter' ||
      enc?.class?.code !== EMERGENCY_CLASS
    ) {
      return;
    }
    sawEmergencyEncounter = true;
    const base = `Bundle.entry[${i}].resource`;
    if (emergencyClaims.length === 0) {
      add(
        'emergency-encounter-needs-emr-subtype',
        'V2.7 §9.19',
        `${base}.class`,
      );
    }
    if (!SECONDS.test(String(enc.period?.start ?? ''))) {
      add(
        'emergency-period-to-the-second',
        'V2.7 §9.19',
        `${base}.period.start`,
      );
    }
    const stamps: unknown[] = (
      Array.isArray(enc.extension) ? enc.extension : []
    )
      .map((x: Json) => x?.valueDateTime)
      .filter((v: unknown) => typeof v === 'string');
    if (stamps.length < 2 || stamps.some((v) => !SECONDS.test(String(v)))) {
      add(
        'emergency-triage-and-service-start-to-the-second',
        'V2.7 §9.19',
        `${base}.extension`,
      );
    }
  });
  if (emergencyClaims.length > 0 && !sawEmergencyEncounter) {
    add('emr-subtype-needs-emergency-encounter', 'V2.7 §9.19', 'Claim.subType');
  }

  return issues;
}
