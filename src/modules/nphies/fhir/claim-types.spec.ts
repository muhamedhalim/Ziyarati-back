import {
  CLAIM_TYPES,
  ClaimTypeRefusedError,
  assertClaimTypeAllowed,
  claimTypeLiteral,
  isAllowedClaimType,
} from './claim-types';
import { ContractUnavailableError } from './nphies-contract.v2_7';

describe('claim-type allow-list (T104)', () => {
  it('allows exactly Professional, Dental and Vision', () => {
    expect([...CLAIM_TYPES]).toEqual(['PROFESSIONAL', 'DENTAL', 'VISION']);
    for (const t of CLAIM_TYPES) expect(assertClaimTypeAllowed(t)).toBe(t);
  });

  it('normalises case and surrounding spaces', () => {
    expect(assertClaimTypeAllowed(' vision ')).toBe('VISION');
  });

  it.each(['INSTITUTIONAL', 'PHARMACY', 'institutional', 'pharmacy'])(
    'refuses the excluded type %s as EXCLUDED, before anything is persisted',
    (t) => {
      try {
        assertClaimTypeAllowed(t);
        throw new Error('not refused');
      } catch (e) {
        expect(e).toBeInstanceOf(ClaimTypeRefusedError);
        expect((e as ClaimTypeRefusedError).why).toBe('EXCLUDED');
      }
    },
  );

  it.each([undefined, null, '', 'oral', 'dentistry', 42, {}])(
    'refuses an unknown value (%p) as UNKNOWN',
    (v) => {
      try {
        assertClaimTypeAllowed(v);
        throw new Error('not refused');
      } catch (e) {
        expect(e).toBeInstanceOf(ClaimTypeRefusedError);
      }
    },
  );

  it('isAllowedClaimType is a strict type guard', () => {
    expect(isAllowedClaimType('DENTAL')).toBe(true);
    expect(isAllowedClaimType('dental')).toBe(false);
    expect(isAllowedClaimType('PHARMACY')).toBe(false);
  });

  it('the literals are candidates in simulated and refused elsewhere (oral stays UNRESOLVED)', () => {
    expect(claimTypeLiteral('PROFESSIONAL', 'simulated')).toBe('professional');
    expect(claimTypeLiteral('DENTAL', 'simulated')).toBe('oral');
    expect(claimTypeLiteral('VISION', 'simulated')).toBe('vision');
    for (const t of CLAIM_TYPES) {
      expect(() => claimTypeLiteral(t, 'production')).toThrow(
        ContractUnavailableError,
      );
      expect(() => claimTypeLiteral(t, 'oba')).toThrow(
        ContractUnavailableError,
      );
    }
  });
});
