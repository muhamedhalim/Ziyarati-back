import { normalizePersonName } from '../../../../common/utils/person-name.util';

/** Shorter words than this only match a service name exactly. */
const MIN_PARTIAL_LENGTH = 3;

/** Case, diacritics, punctuation and the usual Arabic spelling variants removed. */
function normalize(name: string | undefined): string {
  return normalizePersonName(name)
    .replace(/[أإآٱ]/g, 'ا')
    .replace(/ى/g, 'ي')
    .replace(/ة/g, 'ه')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

/**
 * The services a patient's wording names: an exact name wins, otherwise every
 * name that contains the words or is contained in them ("cleaning" finds "Teeth
 * cleaning"; a tapped WhatsApp row arrives cut to 24 characters). No guessing
 * beyond that: zero or several hits are for the patient, or the model, to settle.
 */
export function matchServicesByName<T extends { name: string }>(
  wanted: string | undefined,
  services: readonly T[],
): T[] {
  const words = normalize(wanted);
  if (!words) return [];
  const named = services.map((s) => ({ s, name: normalize(s.name) }));
  const exact = named.filter((n) => n.name === words);
  if (exact.length) return exact.map((n) => n.s);
  return named
    .filter(
      ({ name }) =>
        Math.min(name.length, words.length) >= MIN_PARTIAL_LENGTH &&
        (name.includes(words) || words.includes(name)),
    )
    .map((n) => n.s);
}
