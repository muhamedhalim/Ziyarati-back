import {
  ContractEntry,
  ContractUnavailableError,
  HTML_IG_CANONICAL_MARKERS,
  isV2_7Provenance,
  NPHIES_CONTRACT_GROUPS,
  NPHIES_EMERGENCY,
  NPHIES_EVENTS,
  NPHIES_EVENT_CODE_SYSTEM,
  NPHIES_EXTENSIONS,
  NPHIES_IDENTIFIER_SYSTEMS,
  NPHIES_STRUCTURE_DEFINITION_ROOT,
  usable,
  V2_7_PRINTED_STRUCTURE_DEFINITIONS,
} from './nphies-contract.v2_7';

function allEntries(): Array<[string, ContractEntry]> {
  const out: Array<[string, ContractEntry]> = [];
  for (const [group, value] of Object.entries(NPHIES_CONTRACT_GROUPS)) {
    if ('section' in value && 'status' in value) {
      out.push([group, value as ContractEntry]);
    } else {
      for (const [k, v] of Object.entries(
        value as Record<string, ContractEntry>,
      )) {
        out.push([`${group}.${k}`, v]);
      }
    }
  }
  return out;
}

describe('NPHIES contract registry (V2.7)', () => {
  it('every constant carries a V2.7 section or the register row that blocks it', () => {
    for (const [name, e] of allEntries()) {
      expect({ name, ok: e.section.trim().length > 0 }).toEqual({
        name,
        ok: true,
      });
      expect(e.section).toMatch(/V2\.7|OQ-|MISS-|EXT-/);
    }
  });

  it('every status is one of the three allowed values', () => {
    for (const [, e] of allEntries()) {
      expect(['CONFIRMED_IN_V2_7', 'PENDING', 'UNRESOLVED']).toContain(
        e.status,
      );
    }
  });

  it('no constant comes from the HTML IG V1.0.0 Draft', () => {
    for (const [name, e] of allEntries()) {
      for (const marker of HTML_IG_CANONICAL_MARKERS) {
        expect({ name, value: e.value ?? '' }).not.toEqual(
          expect.objectContaining({ value: expect.stringContaining(marker) }),
        );
      }
      if (e.value !== null) {
        expect({ name, ok: isV2_7Provenance(e.value) }).toEqual({
          name,
          ok: true,
        });
      }
    }
  });

  describe('HTML IG 1.0.0 guard (IG-CHK006, recalibrated 2026-11-30)', () => {
    it('V2.7 prints its own extension URLs under the shared nphies-fs root, so the root alone is not a marker', () => {
      expect(HTML_IG_CANONICAL_MARKERS).not.toContain(
        'nphies.sa/fhir/ksa/nphies-fs',
      );
      expect(
        isV2_7Provenance(
          'http://nphies.sa/fhir/ksa/nphies-fs/StructureDefinition/extension-episode',
        ),
      ).toBe(true);
      expect(
        isV2_7Provenance(
          'http://nphies.sa/fhir/ksa/nphies-fs/StructureDefinition/extension-patientInvoice',
        ),
      ).toBe(true);
    });

    it('refuses a StructureDefinition URL that only the 1.0.0 Draft defines', () => {
      // V2.7 p.54 prints `extension-patientShare`; the 1.0.0 Draft defines `extension-patient-share`.
      expect(
        isV2_7Provenance(
          'http://nphies.sa/fhir/ksa/nphies-fs/StructureDefinition/extension-patient-share',
        ),
      ).toBe(false);
      // V2.7 prints no profile URL for the Claim profiles; 1.0.0 defines them.
      expect(
        isV2_7Provenance(
          'http://nphies.sa/fhir/ksa/nphies-fs/StructureDefinition/professional-claim',
        ),
      ).toBe(false);
    });

    it('matches V2.7 URLs exactly: a re-cased URL is not the printed one', () => {
      expect(
        isV2_7Provenance(
          'http://nphies.sa/fhir/ksa/nphies-fs/StructureDefinition/extension-PatientInvoice',
        ),
      ).toBe(false);
    });

    it('refuses the 1.0.0 business-version suffix and the 1.0.0-only resource roots', () => {
      for (const value of [
        'http://nphies.sa/fhir/ksa/nphies-fs/StructureDefinition/extension-episode|1.0.0',
        'http://nphies.sa/fhir/ksa/nphies-fs/ImplementationGuide/nphies-fs',
        'http://nphies.sa/fhir/ksa/nphies-fs/CapabilityStatement/nphies',
        'http://nphies.sa/fhir/ksa/nphies-fs/MessageDefinition/CancelRequest',
      ]) {
        expect({ value, ok: isV2_7Provenance(value) }).toEqual({
          value,
          ok: false,
        });
      }
    });

    it('every V2.7-printed StructureDefinition sits under the shared root and carries a page reference', () => {
      const rows = Object.entries(V2_7_PRINTED_STRUCTURE_DEFINITIONS);
      expect(rows.length).toBe(70);
      for (const [url, pages] of rows) {
        expect(url.toLowerCase()).toContain(
          NPHIES_STRUCTURE_DEFINITION_ROOT.toLowerCase(),
        );
        expect(pages).toMatch(/^p\.\d+(, p\.\d+)*$/);
        expect(isV2_7Provenance(url)).toBe(true);
      }
    });
  });

  describe('entries downgraded on 2026-11-30 because nphies-fs#1.0.0 contradicts the V2.7 print', () => {
    it.each([
      [
        'NPHIES_EXTENSIONS.SITE_ELIGIBILITY_SYSTEM',
        NPHIES_EXTENSIONS.SITE_ELIGIBILITY_SYSTEM,
        'EXT-14',
      ],
      [
        'NPHIES_EMERGENCY.CLAIM_SUBTYPE_EMR',
        NPHIES_EMERGENCY.CLAIM_SUBTYPE_EMR,
        'EXT-15',
      ],
    ])(
      '%s is UNRESOLVED, keeps the V2.7 printed candidate and is refused outside simulated',
      (_name, entry, ext) => {
        expect(entry.status).toBe('UNRESOLVED');
        expect(entry.section).toContain(ext);
        expect(usable(entry, 'simulated')).toBe(entry.value);
        expect(() => usable(entry, 'oba')).toThrow(ContractUnavailableError);
        expect(() => usable(entry, 'production')).toThrow(
          ContractUnavailableError,
        );
      },
    );

    it('the printed V2.7 values themselves are unchanged (no 1.0.0 value is substituted)', () => {
      expect(NPHIES_EXTENSIONS.SITE_ELIGIBILITY_SYSTEM.value).toBe(
        'http://nphies.sa/Terminology/CodeSystem/siteEligibility',
      );
      expect(NPHIES_EMERGENCY.CLAIM_SUBTYPE_EMR.value).toBe('EMR');
    });
  });

  it('a confirmed constant always has a value; an unknown one never invents one', () => {
    for (const [, e] of allEntries()) {
      if (e.status === 'CONFIRMED_IN_V2_7') expect(e.value).not.toBeNull();
      if (e.status === 'PENDING') expect(e.value).toBeNull();
    }
  });

  it('refuses an UNRESOLVED or PENDING constant outside simulated', () => {
    expect(() => usable(NPHIES_EVENTS.PRIORAUTH_REQUEST, 'oba')).toThrow(
      ContractUnavailableError,
    );
    expect(() =>
      usable(NPHIES_EVENTS.ADVANCED_AUTHORIZATION, 'production'),
    ).toThrow(ContractUnavailableError);
    expect(() => usable(NPHIES_EVENT_CODE_SYSTEM, 'production')).toThrow(
      ContractUnavailableError,
    );
  });

  it('simulated may use an unresolved candidate but never a missing value', () => {
    expect(usable(NPHIES_EVENTS.PRIORAUTH_REQUEST, 'simulated')).toBe(
      'priorauth-request',
    );
    expect(() => usable(NPHIES_EVENT_CODE_SYSTEM, 'simulated')).toThrow(
      ContractUnavailableError,
    );
  });

  it('a confirmed constant is usable in every environment', () => {
    for (const env of ['simulated', 'oba', 'production'] as const) {
      expect(usable(NPHIES_EVENTS.ELIGIBILITY_REQUEST, env)).toBe(
        'eligibility-request',
      );
    }
    expect(
      usable(NPHIES_IDENTIFIER_SYSTEMS.PROVIDER_LICENSE, 'production'),
    ).toBe('http://nphies.sa/license/provider-license');
  });
});
