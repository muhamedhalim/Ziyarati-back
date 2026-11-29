/**
 * Shared ClaimResponse parser for prior authorizations and claims (spec 020, task T108; V2.7 §3.5, §6.2.6, §7.4.2.3;
 * R-27; IG-CHK030/031/047, FIN-CHK006, TXN-CHK038).
 *
 * TWO separate facts are read, never one:
 *   - the PROCESSING outcome: `ClaimResponse.outcome` = queued | partial | complete | error;
 *   - the adjudication DECISION: `extension-adjudication-outcome`, read ONLY when the processing outcome is `complete`
 *     (V2.7 §6.2.6; change history v3.4). A `partial` outcome yields no decision, ever.
 * A decision is never inferred from the HTTP status, the response code or the processing outcome.
 *
 * The decision extension URL and the code list are PENDING MISS-02, so both are PARAMETERS: with no URL no decision is
 * read; a code that is not in the supplied map is `UNRECOGNISED`, never mapped by guessing.
 *
 * Per item, `benefit`, `tax` and `approved-quantity` are required when the outcome is complete (`value` for
 * approved-quantity, `amount` for the others); a complete response that lacks one is reported in `validationErrors`,
 * never silently accepted. Amounts stay the strings they were printed as (no float arithmetic on money). Rejection
 * reason categories are AD, CV, MN, SE and BE (V2.7 §3.5): the leading letters of a reason code such as `MN-1-1`.
 *
 * The input is untrusted (R-09): every field is type-checked and the parser never throws on shape. It never reads the
 * human `disposition` or `diagnostics` text, which may carry PHI.
 */

export type ProcessingOutcome = 'queued' | 'partial' | 'complete' | 'error';
export type AdjudicationDecision =
  | 'APPROVED'
  | 'PARTIALLY_APPROVED'
  | 'REJECTED'
  | 'UNRECOGNISED';

/** The category literals of an item's adjudication (core FHIR `adjudication` ValueSet, required by V2.7 §6.2.6). */
export const ITEM_CATEGORIES = ['benefit', 'tax', 'approved-quantity'] as const;
export type ItemCategory = (typeof ITEM_CATEGORIES)[number];

export const REJECTION_CATEGORIES = ['AD', 'CV', 'MN', 'SE', 'BE'] as const;
export type RejectionCategory = (typeof REJECTION_CATEGORIES)[number];

export interface ParsedAdjudicationLine {
  /** `adjudication.category` first coding, raw. */
  category: string;
  /** `adjudication.amount.value` as printed, or null. */
  amount: string | null;
  /** `adjudication.value` as printed, or null (used by approved-quantity). */
  value: string | null;
  currency: string | null;
  reasonCodes: string[];
}

export interface ParsedClaimResponseItem {
  /** `item.itemSequence`. */
  sequence: number | null;
  lines: ParsedAdjudicationLine[];
}

export interface ClaimResponseValidationError {
  rule: 'COMPLETE_MISSING_CATEGORY' | 'COMPLETE_ITEM_WITHOUT_SEQUENCE';
  itemSequence: number | null;
  category: ItemCategory | null;
}

export interface ParsedClaimResponse {
  found: boolean;
  processingOutcome: ProcessingOutcome | null;
  /** Null unless the outcome is complete AND the URL is known AND the extension is present. */
  decision: AdjudicationDecision | null;
  /** The raw decision code, kept for the register. Null when no decision was read. */
  decisionCode: string | null;
  /** `ClaimResponse.identifier[0].value`. */
  responseIdentifier: string | null;
  /** `ClaimResponse.preAuthRef`. */
  preAuthRef: string | null;
  /** `ClaimResponse.preAuthPeriod` as printed. */
  preAuthPeriod: Record<string, unknown> | null;
  /** Null while the reissue extension URL is PENDING (MISS-02). */
  reissueReason: string | null;
  items: ParsedClaimResponseItem[];
  rejectionCategories: RejectionCategory[];
  /** Every reason code seen on any item, raw. */
  reasonCodes: string[];
  /** Coded details of an accompanying OperationOutcome; never free text. */
  errorCodes: string[];
  validationErrors: ClaimResponseValidationError[];
  /** True when a complete response misses a mandatory category: it must not drive a financial state. */
  incompleteResponse: boolean;
  /** Raw codes this parser saw and could not place. */
  unknownCodes: string[];
}

export interface ClaimResponseParseOptions {
  /** URL of `extension-adjudication-outcome`; null/absent while PENDING (MISS-02): then no decision is read. */
  decisionExtensionUrl?: string | null;
  /** Raw decision code -> decision. A code outside the map is UNRECOGNISED. EMPTY until MISS-02 (T205). */
  decisionCodes?: ReadonlyMap<
    string,
    Exclude<AdjudicationDecision, 'UNRECOGNISED'>
  >;
  /** URL of the adjudication reissue extension; absent while PENDING. */
  reissueExtensionUrl?: string | null;
}

type Json = Record<string, any>;

const OUTCOMES = new Set(['queued', 'partial', 'complete', 'error']);
const str = (v: unknown): string | null =>
  typeof v === 'string' && v.length > 0 ? v : null;
const firstCode = (cc: unknown): string | null => {
  const coding = (cc as Json | undefined)?.coding;
  return Array.isArray(coding) ? str(coding[0]?.code) : null;
};
const num = (v: unknown): string | null =>
  typeof v === 'number' && Number.isFinite(v) ? String(v) : null;

function parseBody(body: Buffer | string | Json): Json | null {
  if (Buffer.isBuffer(body) || typeof body === 'string') {
    try {
      const v = JSON.parse(body.toString());
      return v && typeof v === 'object' && !Array.isArray(v) ? v : null;
    } catch {
      return null;
    }
  }
  return body && typeof body === 'object' ? body : null;
}

export function parseClaimResponse(
  body: Buffer | string | Json,
  options: ClaimResponseParseOptions = {},
): ParsedClaimResponse {
  const empty: ParsedClaimResponse = {
    found: false,
    processingOutcome: null,
    decision: null,
    decisionCode: null,
    responseIdentifier: null,
    preAuthRef: null,
    preAuthPeriod: null,
    reissueReason: null,
    items: [],
    rejectionCategories: [],
    reasonCodes: [],
    errorCodes: [],
    validationErrors: [],
    incompleteResponse: false,
    unknownCodes: [],
  };
  const doc = parseBody(body);
  if (!doc) return empty;

  const bare: Json[] =
    doc.resourceType === 'OperationOutcome' ? [{ resource: doc }] : [];
  const entries: Json[] = Array.isArray(doc.entry) ? doc.entry : bare;
  const resources: Json[] = entries
    .map((e) => e?.resource)
    .filter((r): r is Json => !!r && typeof r === 'object');
  const response = resources.find((r) => r.resourceType === 'ClaimResponse');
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
  const raw = response.outcome;
  let processingOutcome: ProcessingOutcome | null = null;
  if (typeof raw === 'string') {
    if (OUTCOMES.has(raw)) processingOutcome = raw as ProcessingOutcome;
    else unknownCodes.push(`outcome:${raw}`);
  }

  // The decision: only for `complete`, only through a known URL, only through a known code.
  let decision: AdjudicationDecision | null = null;
  let decisionCode: string | null = null;
  const decisionUrl = options.decisionExtensionUrl ?? null;
  if (processingOutcome === 'complete' && decisionUrl) {
    const exts: Json[] = Array.isArray(response.extension)
      ? response.extension
      : [];
    const ext = exts.find((x) => x?.url === decisionUrl);
    const code = firstCode(ext?.valueCodeableConcept) ?? str(ext?.valueCode);
    if (code) {
      decisionCode = code;
      decision = options.decisionCodes?.get(code) ?? 'UNRECOGNISED';
      if (decision === 'UNRECOGNISED') unknownCodes.push(`decision:${code}`);
    }
  }

  let reissueReason: string | null = null;
  const reissueUrl = options.reissueExtensionUrl ?? null;
  if (reissueUrl) {
    const exts: Json[] = Array.isArray(response.extension)
      ? response.extension
      : [];
    const ext = exts.find((x) => x?.url === reissueUrl);
    reissueReason = firstCode(ext?.valueCodeableConcept) ?? str(ext?.valueCode);
  }

  const items: ParsedClaimResponseItem[] = [];
  const reasonCodes: string[] = [];
  const rejection = new Set<RejectionCategory>();
  const rawItems: Json[] = Array.isArray(response.item) ? response.item : [];
  for (const it of rawItems) {
    const lines: ParsedAdjudicationLine[] = [];
    const adjs: Json[] = Array.isArray(it?.adjudication) ? it.adjudication : [];
    for (const a of adjs) {
      const category = firstCode(a?.category);
      if (!category) continue;
      const reasons: string[] = [];
      const codings: Json[] = Array.isArray(a?.reason?.coding)
        ? a.reason.coding
        : [];
      for (const c of codings) {
        const rc = str(c?.code);
        if (!rc) continue;
        reasons.push(rc);
        reasonCodes.push(rc);
        const prefix = rc.split('-')[0].toUpperCase();
        if ((REJECTION_CATEGORIES as readonly string[]).includes(prefix)) {
          rejection.add(prefix as RejectionCategory);
        } else {
          unknownCodes.push(`reason:${rc}`);
        }
      }
      lines.push({
        category,
        amount: num(a?.amount?.value),
        value: num(a?.value),
        currency: str(a?.amount?.currency),
        reasonCodes: reasons,
      });
    }
    items.push({
      sequence:
        typeof it?.itemSequence === 'number' &&
        Number.isInteger(it.itemSequence)
          ? it.itemSequence
          : null,
      lines,
    });
  }

  // A complete response must carry benefit, tax and approved-quantity on every item (V2.7 §6.2.6).
  const validationErrors: ClaimResponseValidationError[] = [];
  if (processingOutcome === 'complete') {
    for (const it of items) {
      if (it.sequence === null) {
        validationErrors.push({
          rule: 'COMPLETE_ITEM_WITHOUT_SEQUENCE',
          itemSequence: null,
          category: null,
        });
        continue;
      }
      for (const category of ITEM_CATEGORIES) {
        const line = it.lines.find((l) => l.category === category);
        const present =
          !!line &&
          (category === 'approved-quantity'
            ? line.value !== null
            : line.amount !== null);
        if (!present) {
          validationErrors.push({
            rule: 'COMPLETE_MISSING_CATEGORY',
            itemSequence: it.sequence,
            category,
          });
        }
      }
    }
  }

  const idList: Json[] = Array.isArray(response.identifier)
    ? response.identifier
    : [];
  return {
    found: true,
    processingOutcome,
    decision,
    decisionCode,
    responseIdentifier: str(idList[0]?.value),
    preAuthRef: str(response.preAuthRef),
    preAuthPeriod:
      response.preAuthPeriod && typeof response.preAuthPeriod === 'object'
        ? (response.preAuthPeriod as Record<string, unknown>)
        : null,
    reissueReason,
    items,
    rejectionCategories: [...rejection],
    reasonCodes,
    errorCodes,
    validationErrors,
    incompleteResponse: validationErrors.length > 0,
    unknownCodes,
  };
}
