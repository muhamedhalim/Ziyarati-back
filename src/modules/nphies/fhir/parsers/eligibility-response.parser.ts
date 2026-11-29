import { NPHIES_EXTENSIONS } from '../nphies-contract.v2_7';

/**
 * Structural CoverageEligibilityResponse parser (spec 020, task T098; V2.7 §7.1.2.1).
 *
 * It reads only what core FHIR R4 fixes (`outcome`, `insurance.inforce`, `insurance.item.benefit`) and the
 * `siteEligibility` coding whose SYSTEM V2.7 prints. Every code is kept RAW: nothing is mapped, translated or
 * defaulted by guessing, and an unknown value is reported in `unknownCodes`, never dropped. The reason a coverage is
 * not in force is an extension whose URL is still PENDING (MISS-01), so it is reported absent until T102 supplies it.
 * The input is untrusted (R-09): every field is type-checked, and the parser never throws on shape. It never reads
 * the human `diagnostics` text, which may carry PHI.
 */

export type EligibilityOutcome = 'queued' | 'partial' | 'complete' | 'error';

export interface EligibilityBenefit {
  /** `item.category` first coding, raw. */
  category: string | null;
  /** `item.benefit.type` first coding, raw. */
  type: string | null;
  network: string | null;
  unit: string | null;
  term: string | null;
  /** Decimal values are kept as the strings they were printed as (no float arithmetic on money). */
  allowed: string | null;
  used: string | null;
  currency: string | null;
}

export interface ParsedEligibilityResponse {
  /** The response resource was found. */
  found: boolean;
  outcome: EligibilityOutcome | null;
  /** `insurance[0].inforce`; null when absent. */
  inforce: boolean | null;
  /** The raw `siteEligibility` code, or null when the response carries none. */
  siteEligibility: { system: string; code: string } | null;
  /** Null while the extension URL is PENDING (MISS-01). */
  notInForceReason: string | null;
  benefits: EligibilityBenefit[];
  /** Coded error details of an accompanying OperationOutcome; never free text. */
  errorCodes: string[];
  /** Raw codes this parser saw and could not place; kept for the register, never interpreted. */
  unknownCodes: string[];
}

type Json = Record<string, any>;

const OUTCOMES = new Set(['queued', 'partial', 'complete', 'error']);

const str = (v: unknown): string | null =>
  typeof v === 'string' && v.length > 0 ? v : null;

const firstCode = (cc: unknown): string | null => {
  const coding = (cc as Json | undefined)?.coding;
  return Array.isArray(coding) ? str(coding[0]?.code) : null;
};

/** A FHIR decimal or integer as the string it is, or null when it is not a finite number. */
const num = (v: unknown): string | null =>
  typeof v === 'number' && Number.isFinite(v) ? String(v) : null;

function benefitsOf(insurance: Json): EligibilityBenefit[] {
  const out: EligibilityBenefit[] = [];
  const items: Json[] = Array.isArray(insurance.item) ? insurance.item : [];
  for (const item of items) {
    const base = {
      category: firstCode(item?.category),
      network: firstCode(item?.network),
      unit: firstCode(item?.unit),
      term: firstCode(item?.term),
    };
    const benefits: Json[] = Array.isArray(item?.benefit) ? item.benefit : [];
    for (const b of benefits) {
      const allowedMoney = b?.allowedMoney as Json | undefined;
      const usedMoney = b?.usedMoney as Json | undefined;
      out.push({
        ...base,
        type: firstCode(b?.type),
        allowed:
          num(allowedMoney?.value) ??
          num(b?.allowedUnsignedInt) ??
          str(b?.allowedString),
        used: num(usedMoney?.value) ?? num(b?.usedUnsignedInt) ?? null,
        currency: str(allowedMoney?.currency) ?? str(usedMoney?.currency),
      });
    }
  }
  return out;
}

export function parseEligibilityResponse(
  body: Buffer | string | Record<string, any>,
): ParsedEligibilityResponse {
  const empty: ParsedEligibilityResponse = {
    found: false,
    outcome: null,
    inforce: null,
    siteEligibility: null,
    notInForceReason: null,
    benefits: [],
    errorCodes: [],
    unknownCodes: [],
  };

  let doc: Json | null = null;
  if (Buffer.isBuffer(body) || typeof body === 'string') {
    try {
      const v = JSON.parse(body.toString());
      doc = v && typeof v === 'object' && !Array.isArray(v) ? v : null;
    } catch {
      doc = null;
    }
  } else {
    doc = body;
  }
  if (!doc) return empty;

  // A rejection is a bare OperationOutcome (HTTP 4xx), not a message Bundle.
  const bare: Json[] =
    doc.resourceType === 'OperationOutcome' ? [{ resource: doc }] : [];
  const entries: Json[] = Array.isArray(doc.entry) ? doc.entry : bare;
  const resources: Json[] = entries
    .map((e) => e?.resource)
    .filter((r): r is Json => !!r && typeof r === 'object');
  const response = resources.find(
    (r) => r.resourceType === 'CoverageEligibilityResponse',
  );
  const outcomeResource = resources.find(
    (r) => r.resourceType === 'OperationOutcome',
  );

  const errorCodes: string[] = [];
  const issues: Json[] = Array.isArray(outcomeResource?.issue)
    ? outcomeResource!.issue
    : [];
  for (const i of issues) {
    const code = firstCode(i?.details);
    if (code) errorCodes.push(code);
  }

  if (!response) return { ...empty, errorCodes };

  const unknownCodes: string[] = [];
  const rawOutcome = response.outcome;
  let outcome: EligibilityOutcome | null = null;
  if (typeof rawOutcome === 'string') {
    if (OUTCOMES.has(rawOutcome)) outcome = rawOutcome as EligibilityOutcome;
    else unknownCodes.push(`outcome:${rawOutcome}`);
  }

  const insuranceList: Json[] = Array.isArray(response.insurance)
    ? response.insurance
    : [];
  const insurance: Json = insuranceList[0] ?? {};
  const inforce =
    typeof insurance.inforce === 'boolean' ? insurance.inforce : null;

  // siteEligibility is found by its coding SYSTEM (printed in V2.7 §7.1.2.1), wherever the extension sits.
  const system = NPHIES_EXTENSIONS.SITE_ELIGIBILITY_SYSTEM.value as string;
  let siteEligibility: ParsedEligibilityResponse['siteEligibility'] = null;
  const extensionSources: Json[] = [response, insurance];
  for (const src of extensionSources) {
    const exts: Json[] = Array.isArray(src.extension) ? src.extension : [];
    for (const ext of exts) {
      const codings: Json[] = Array.isArray(ext?.valueCodeableConcept?.coding)
        ? ext.valueCodeableConcept.coding
        : [];
      const hit = codings.find(
        (c) => c?.system === system && typeof c?.code === 'string',
      );
      if (hit && !siteEligibility) {
        siteEligibility = { system, code: hit.code as string };
      }
    }
  }

  // The reason is read only through a URL the registry holds; it is null (PENDING) today, so the reason is absent.
  const reasonUrl = NPHIES_EXTENSIONS.NOT_IN_FORCE_REASON.value;
  let notInForceReason: string | null = null;
  if (reasonUrl) {
    for (const src of extensionSources) {
      const exts: Json[] = Array.isArray(src.extension) ? src.extension : [];
      const ext = exts.find((x) => x?.url === reasonUrl);
      notInForceReason =
        firstCode(ext?.valueCodeableConcept) ?? str(ext?.valueCode);
      if (notInForceReason) break;
    }
  }

  return {
    found: true,
    outcome,
    inforce,
    siteEligibility,
    notInForceReason,
    benefits: benefitsOf(insurance),
    errorCodes,
    unknownCodes,
  };
}
