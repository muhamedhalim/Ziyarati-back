/**
 * Embedding tokens in the AI-token allowance (subscription audit 2026-11-11, SUB-14 / embedding gap).
 *
 * POLICY (explicit, tested):
 *  1. Embedding tokens are AI tokens. They count toward the clinic's monthly `max_ai_tokens` in the SAME
 *     counter as chat (`subscription_usage.ai_tokens_used`), so one allowance, one dashboard figure.
 *     No separate embedding quota or price is invented: the cost ledger keeps pricing them from the
 *     price catalog exactly as before, and a clinic that needs more allowance buys the existing
 *     AI_TOKENS capacity. Whether embeddings should instead carry their own allowance or a different
 *     weight than chat tokens is a COMMERCIAL decision that needs a price/weight configured by the
 *     owner - see docs/PAID-ACTIVATION-RUNBOOK.md ("Open commercial settings").
 *  2. Clinic-initiated indexing (`kind: 'CONTENT'` - knowledge entries, training files, re-embedding)
 *     RESERVES an estimate atomically before the provider is paid and is refused when the allowance
 *     cannot cover it; the reservation is trued up to the provider's real count (released on failure).
 *  3. Query and memory embeddings (`QUERY` / `MEMORY`) belong to a chat turn that was already admitted
 *     (or a lookup that must not fail mid-conversation), so they are metered after the fact and
 *     never refused - the same rule chat uses for the tokens of a turn already in flight.
 *  4. Cached vectors cost nothing and are not charged. An operation key that the cost ledger has
 *     already recorded (a replayed or retried job) is not charged twice.
 */

/** Characters per token assumed when estimating a reservation: deliberately pessimistic (Arabic and code tokenize shorter than English). */
const CHARS_PER_TOKEN = 2;

/** Upper-bound estimate of the tokens an embedding call over `texts` will use. At least 1. */
export function estimateEmbeddingTokens(texts: readonly string[]): number {
  let chars = 0;
  for (const t of texts) chars += t.length;
  return Math.max(1, Math.ceil(chars / CHARS_PER_TOKEN));
}
