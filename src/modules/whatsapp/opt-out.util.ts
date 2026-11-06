/**
 * FND-024 — inbound WhatsApp opt-out keyword matching.
 *
 * The keyword set is DATA (read from the `whatsapp.opt_out_keywords` platform
 * setting — see `settings.registry.ts`), never hardcoded here, so it can be
 * extended (new terms, dialects) without a deploy.
 *
 * Matching is EXACT on the whole (normalized) message, not a substring
 * search — the standard opt-out UX is a customer texting just "STOP", and
 * substring matching would false-positive on an unrelated sentence that
 * happens to contain a keyword-shaped word.
 */

/**
 * Trim, collapse internal whitespace, strip trailing punctuation (Latin and
 * Arabic), and lowercase. `.toLowerCase()` is a safe no-op on Arabic script
 * (no case distinction), so this one normalizer covers both scripts.
 */
function normalizeForOptOutMatch(text: string): string {
  return text
    .trim()
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .replace(/[.!؟?,،]+$/g, '')
    .trim();
}

<<<<<<< HEAD
=======
/**
 * Keyword separators: the Latin comma, the Arabic comma (`،` — what an Arabic
 * keyboard types) and line breaks. Without the Arabic comma, `stop،إلغاء`
 * silently became ONE keyword that no patient would ever send.
 */
const KEYWORD_SEPARATOR = /[,،\r\n]+/;

>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4
/** Parses the comma-separated setting value into a normalized, de-duplicated keyword list. */
export function parseOptOutKeywords(keywordsCsv: string): string[] {
  return Array.from(
    new Set(
      keywordsCsv
<<<<<<< HEAD
        .split(',')
=======
        .split(KEYWORD_SEPARATOR)
>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4
        .map((k) => normalizeForOptOutMatch(k))
        .filter(Boolean),
    ),
  );
}

<<<<<<< HEAD
=======
/** Bounds enforced when the setting is WRITTEN (the matcher itself stays tolerant). */
export const OPT_OUT_KEYWORD_LIMITS = {
  MAX_KEYWORDS: 50,
  MAX_KEYWORD_LENGTH: 40,
  MAX_TOTAL_LENGTH: 1000,
} as const;

/**
 * Everyday words a patient sends for some OTHER reason. An opt-out matches the
 * whole message, so listing one of these would silently opt a patient out of
 * every message the first time they said "yes" or "cancel" (the latter being
 * how they cancel an APPOINTMENT, which is the AI's job, not an unsubscribe).
 * Compared after the same normalisation as the keywords themselves.
 */
const OPT_OUT_COLLISION_WORDS: ReadonlySet<string> = new Set(
  [
    // English
    'cancel', 'yes', 'no', 'ok', 'okay', 'hi', 'hello', 'hey', 'thanks',
    'thank you', 'thx', 'confirm', 'confirmed', 'yes please', 'sure',
    // Arabic
    'إلغاء', 'الغاء', 'نعم', 'لا', 'تمام', 'شكرا', 'شكراً', 'مرحبا',
    'اهلا', 'أهلا', 'السلام عليكم', 'اوكي', 'موافق', 'ايوه', 'أيوه',
  ].map(normalizeForOptOutMatch),
);

/**
 * Write-time check for the keyword setting. Returns `null` when acceptable, or a
 * short reason (naming the offending keyword) for the 400 the admin sees.
 * Shares `parseOptOutKeywords` with the matcher, so what is validated is
 * exactly what is later matched.
 */
export function validateOptOutKeywords(value: string): string | null {
  if (value.length > OPT_OUT_KEYWORD_LIMITS.MAX_TOTAL_LENGTH) {
    return `must be at most ${OPT_OUT_KEYWORD_LIMITS.MAX_TOTAL_LENGTH} characters`;
  }
  const keywords = parseOptOutKeywords(value);
  if (keywords.length === 0) {
    return 'must contain at least one keyword — an empty list would switch opt-out detection off for every clinic';
  }
  if (keywords.length > OPT_OUT_KEYWORD_LIMITS.MAX_KEYWORDS) {
    return `must contain at most ${OPT_OUT_KEYWORD_LIMITS.MAX_KEYWORDS} keywords`;
  }
  const tooLong = keywords.find(
    (k) => k.length > OPT_OUT_KEYWORD_LIMITS.MAX_KEYWORD_LENGTH,
  );
  if (tooLong) {
    return `keyword "${tooLong.slice(0, 20)}…" is longer than ${OPT_OUT_KEYWORD_LIMITS.MAX_KEYWORD_LENGTH} characters`;
  }
  const collision = keywords.find((k) => OPT_OUT_COLLISION_WORDS.has(k));
  if (collision) {
    return `keyword "${collision}" is an everyday word patients send for other reasons and would opt them out by accident`;
  }
  return null;
}

/**
 * The keyword CSV to MATCH against. A stored value that is not a string or that
 * parses to no keywords (a row edited directly in the database bypasses the
 * write-time validator) must not silently disable opt-out detection platform
 * wide, so it falls back to the registry default and reports `usedFallback`.
 */
export function resolveOptOutKeywords(
  stored: unknown,
  fallbackCsv: string,
): { csv: string; usedFallback: boolean } {
  if (typeof stored === 'string' && parseOptOutKeywords(stored).length > 0) {
    return { csv: stored, usedFallback: false };
  }
  return { csv: fallbackCsv, usedFallback: true };
}

>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4
/** True when `content` (an inbound message) exactly matches one of the configured opt-out keywords, after normalization. */
export function isOptOutMessage(content: string, keywordsCsv: string): boolean {
  const normalized = normalizeForOptOutMatch(content);
  if (!normalized) return false;
  return parseOptOutKeywords(keywordsCsv).includes(normalized);
}
