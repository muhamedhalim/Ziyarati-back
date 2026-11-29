import type { AdjudicationDecision } from './parsers/claim-response.parser';

/**
 * Synthetic response codes of the simulator (spec 020, Phase 4). The real adjudication-decision extension URL, its code
 * list and the adjudication-error ValueSet are PENDING MISS-02 (T205). In `simulated` ONLY, the services read the
 * placeholders the simulator prints so the whole lifecycle can be exercised; in any other environment these maps are
 * empty, so no decision is ever read and every error code is unknown (never guessed). Nothing here is a real NPHIES code.
 */
export const SIMULATED_DECISION_CODES: ReadonlyMap<
  string,
  Exclude<AdjudicationDecision, 'UNRECOGNISED'>
> = new Map([
  ['SYNTH-APPROVED', 'APPROVED'],
  ['SYNTH-PARTIALLY-APPROVED', 'PARTIALLY_APPROVED'],
  ['SYNTH-REJECTED', 'REJECTED'],
]);

/** The synthetic adjudication-error codes the simulator prints in a Task `error` output. */
export const SIMULATED_TASK_ERROR_CODES: ReadonlySet<string> = new Set([
  'SYNTH-ADJ-ERROR-1',
]);
