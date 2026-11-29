import {
  ContractEntry,
  ContractEnvironment,
  NPHIES_CLAIM_TYPES,
  usable,
} from './nphies-contract.v2_7';

/**
 * The claim-type allow-list (spec 020, task T104; owner decision 1; V2.7 §3.5, §9.8). Prior authorization and claims
 * are built for Professional, Dental and Vision only. Institutional and Pharmacy are refused BEFORE anything is
 * persisted, in every environment. The internal values are the ones the database CHECK allows
 * (`nphies_authorizations.claim_type`, `nphies_claims.claim_type`). The NPHIES literal of each comes only from the
 * contract registry; `oral` (Dental) stays UNRESOLVED there until OQ-TRM-03 is answered (T115).
 */
export const CLAIM_TYPES = ['PROFESSIONAL', 'DENTAL', 'VISION'] as const;
export type ClaimType = (typeof CLAIM_TYPES)[number];

/** Named so the refusal is explicit and testable; an unknown value is refused as well. */
export const EXCLUDED_CLAIM_TYPES = ['INSTITUTIONAL', 'PHARMACY'] as const;

const REGISTRY: Record<ClaimType, ContractEntry> = {
  PROFESSIONAL: NPHIES_CLAIM_TYPES.PROFESSIONAL,
  DENTAL: NPHIES_CLAIM_TYPES.DENTAL,
  VISION: NPHIES_CLAIM_TYPES.VISION,
};

export class ClaimTypeRefusedError extends Error {
  constructor(
    readonly claimType: string,
    readonly why: 'EXCLUDED' | 'UNKNOWN',
  ) {
    super(
      why === 'EXCLUDED'
        ? `The claim type "${claimType}" is out of scope: only Professional, Dental and Vision are supported.`
        : `The claim type "${claimType}" is not recognised: only Professional, Dental and Vision are supported.`,
    );
    this.name = 'ClaimTypeRefusedError';
  }
}

export function isAllowedClaimType(value: unknown): value is ClaimType {
  return (
    typeof value === 'string' &&
    (CLAIM_TYPES as readonly string[]).includes(value)
  );
}

/** Returns the claim type, or throws `ClaimTypeRefusedError`. Case-insensitive on input, canonical on output. */
export function assertClaimTypeAllowed(value: unknown): ClaimType {
  const normalised =
    typeof value === 'string' ? value.trim().toUpperCase() : '';
  if (isAllowedClaimType(normalised)) return normalised;
  if ((EXCLUDED_CLAIM_TYPES as readonly string[]).includes(normalised)) {
    throw new ClaimTypeRefusedError(normalised, 'EXCLUDED');
  }
  throw new ClaimTypeRefusedError(String(value).slice(0, 40), 'UNKNOWN');
}

/** The NPHIES literal of an allowed claim type, or a `ContractUnavailableError` while the registry holds none. */
export function claimTypeLiteral(
  type: ClaimType,
  environment: ContractEnvironment,
): string {
  return usable(REGISTRY[type], environment);
}
