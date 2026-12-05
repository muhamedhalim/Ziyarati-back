/**
 * A person's name reduced to what identifies them, for a same-person comparison:
 * compatibility-normalised, Arabic diacritics and tatweel dropped, whitespace
 * collapsed, case folded. An empty result never matches anything.
 */
export function normalizePersonName(name: string | null | undefined): string {
  return (name ?? '')
    .normalize('NFKC')
    .replace(/[\u064B-\u065F\u0670\u0640]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}
