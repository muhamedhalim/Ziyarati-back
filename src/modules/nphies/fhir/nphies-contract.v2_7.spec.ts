import {
  ContractEntry,
  ContractUnavailableError,
  HTML_IG_CANONICAL_MARKERS,
  NPHIES_CONTRACT_GROUPS,
  NPHIES_EVENTS,
  NPHIES_EVENT_CODE_SYSTEM,
  NPHIES_IDENTIFIER_SYSTEMS,
  usable,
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
    }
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
