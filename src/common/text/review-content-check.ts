/**
 * Spec 022 (T061, contracts/reviews.md rule 6) — the automated checks a patient's review comment
 * goes through before it is published. Any flag holds the review as `PENDING_CHECK` for a platform
 * moderator; nothing is rewritten or silently dropped.
 *
 * Deliberately simple and explainable: contact details and links (a review is not an advert and
 * must not carry anyone's phone or email), a short list of abusive terms in Arabic and English,
 * and the same text the patient already used in another review.
 */
export type ReviewCheckFlag =
  | 'CONTACT_PHONE'
  | 'CONTACT_EMAIL'
  | 'LINK'
  | 'BLOCKED_TERM'
  | 'REPEATED_TEXT';

const ARABIC_DIGITS = /[٠-٩۰-۹]/g;

/** Western digits for Arabic-Indic ones, so "٠٥٠١٢٣٤٥٦٧" is a phone number too. */
function westernDigits(text: string): string {
  return text.replace(ARABIC_DIGITS, (d) =>
    String((d.charCodeAt(0) & 0xf) % 10),
  );
}

/** Seven or more digits, allowing spaces, dots, dashes and a leading + between them. */
const PHONE = /(?:\+?\d[\s.\-()]*){7,}/;
const EMAIL = /[^\s@]+@[^\s@]+\.[^\s@]{2,}/;
const LINK =
  /\b(?:https?:\/\/|www\.)\S+|\b[a-z0-9-]{2,}\.(?:com|net|org|sa|io|me|co|info|biz|app|link|ly)\b/i;

/**
 * Terms that hold a review for a moderator. Matched as whole words after normalisation; kept short
 * on purpose — moderators decide, the list only routes.
 */
const BLOCKED_TERMS: readonly string[] = [
  // English
  'idiot',
  'stupid',
  'scam',
  'fraud',
  'thief',
  'thieves',
  'liar',
  'fuck',
  'shit',
  'bitch',
  // Arabic
  'حرامي',
  'حرامية',
  'نصاب',
  'نصابين',
  'كذاب',
  'غبي',
  'حمار',
  'كلب',
  'وسخ',
  'زبالة',
];

/** Lower case, Arabic letter variants folded, diacritics and tatweel removed. */
export function normaliseReviewText(text: string): string {
  return text
    .toLowerCase()
    .normalize('NFKC')
    .replace(/[ً-ٰٟـ]/g, '')
    .replace(/[إأآ]/g, 'ا')
    .replace(/ى/g, 'ي')
    .replace(/ة/g, 'ه')
    .replace(/\s+/g, ' ')
    .trim();
}

const BLOCKED = new Set(BLOCKED_TERMS.map(normaliseReviewText));

export function checkReviewComment(
  comment: string | null | undefined,
  previousComments: readonly string[] = [],
): ReviewCheckFlag[] {
  if (!comment || !comment.trim()) return [];
  const flags = new Set<ReviewCheckFlag>();
  const digits = westernDigits(comment);

  if (PHONE.test(digits)) flags.add('CONTACT_PHONE');
  if (EMAIL.test(comment)) flags.add('CONTACT_EMAIL');
  if (LINK.test(comment)) flags.add('LINK');

  const normal = normaliseReviewText(comment);
  const words = normal.split(/[^\p{L}\p{N}]+/u).filter(Boolean);
  // An Arabic word may carry a one-letter prefix (و / ال / ب ...): check the word and the word
  // without its common prefixes.
  for (const word of words) {
    const bare = word.replace(/^(?:وال|بال|كال|فال|لل|ال|و|ف|ب)/u, '');
    if (BLOCKED.has(word) || BLOCKED.has(bare)) {
      flags.add('BLOCKED_TERM');
      break;
    }
  }

  if (
    normal.length >= 20 &&
    previousComments.some((c) => normaliseReviewText(c) === normal)
  ) {
    flags.add('REPEATED_TEXT');
  }
  return [...flags];
}
