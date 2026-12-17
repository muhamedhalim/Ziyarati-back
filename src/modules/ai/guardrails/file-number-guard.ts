/**
 * No patient-facing assistant asks for a patient file (medical record) number.
 *
 * WHY A SERVER-SIDE GUARD. Nothing in the platform ever needs one: a patient is
 * identified by name and National ID / Iqama. But the words are the model's, and
 * it also reads each clinic's own instructions and notes, where "ask for the
 * file number" is a common front-desk habit. The prompt forbids it; this makes
 * it hold whatever a clinic wrote or the model paraphrased.
 *
 * A request for it becomes a request for the ID number, in the sentence's own
 * language; if the sentence already asks for the ID, the extra item is dropped.
 * A sentence saying it is NOT needed is left alone.
 */

const AR_FILE =
  '(?:رقم|رقمك)\\s+(?:(?:ال)?ملف(?:ك|كم|ه|ها)?|(?:ال)?سجل(?:ك|كم)?\\s+(?:ال)?طبي)(?:\\s+(?:ال)?(?:طبي|مريض|صحي|علاجي))?(?:\\s+(?:لدينا|لدى العيادة|في العيادة))?';
const EN_FILE =
  "(?:(?:patient|medical|clinic|health|chart)(?:[’']s)?\\s+)*(?:(?:file|chart|(?:medical|patient)\\s+record|record)\\s*(?:number|no\\.?(?![a-z])|id\\b|#)|\\bmrn\\b)";
const FILE = `(?:${AR_FILE}|${EN_FILE})`;

const MENTION = new RegExp(FILE, 'iu');
/** The sentence already names the ID that is really needed. */
const ASKS_ID =
  /هوي[ةه]|[إا]قام[ةه]|national\s+id|iqama|residency\s+id|\bid\s+(?:number|card)\b/iu;

const AFTER_JOINER = new RegExp(
  `(?:\\s*[,،/]\\s*|\\s+)(?:(?:and|or|أو|او)\\s+|و\\s*)?(?:also\\s+)?(?:(?:your|the|his|her|their)\\s+)?${FILE}`,
  'giu',
);
const BEFORE_JOINER = new RegExp(
  `(?:ال)?${FILE}\\s*(?:[,،/]\\s*(?:and\\s+|or\\s+|أو\\s+|او\\s+|و\\s*)?|(?:and|or|أو|او)\\s+|و\\s*)(?:(?:your|the)\\s+(?=national|iqama|id|residency))?`,
  'giu',
);

/** "you do not need a file number", "لا نحتاج رقم الملف", "رقم الملف غير مطلوب". */
const NEGATED_BEFORE =
  /(?:^|[\s(])(?:لا|ليس|ليست|لست|لسنا|بدون|دون|no|not|never|without|cannot|\S+n[’']t)\s+(?:[^\s,،;؛]+\s+){0,5}$/iu;
const NEGATED_AFTER =
  /^\s*(?:غير\s+(?:مطلوب|ضروري|لازم)|ليس\s|لا\s+(?:يلزم|يشترط)|(?:is|are)\s*(?:not|n[’']t)\b|isn[’']t\b)/iu;

function rewriteSentence(sentence: string): string {
  const hit = MENTION.exec(sentence);
  if (!hit) return sentence;
  const before = sentence.slice(0, hit.index);
  const after = sentence.slice(hit.index + hit[0].length);
  if (NEGATED_BEFORE.test(before) || NEGATED_AFTER.test(after)) return sentence;

  if (ASKS_ID.test(sentence.replace(new RegExp(FILE, 'giu'), ''))) {
    const dropped = sentence
      .replace(BEFORE_JOINER, '')
      .replace(AFTER_JOINER, '');
    if (!MENTION.test(dropped)) return dropped;
  }
  return sentence.replace(new RegExp(FILE, 'giu'), (phrase) =>
    /\p{Script=Arabic}/u.test(phrase)
      ? 'رقم الهوية الوطنية أو الإقامة'
      : 'National ID or Iqama number',
  );
}

/** `reply` with every request for a file number turned into the one for the ID. */
export function withoutFileNumberRequest(reply: string): string {
  if (!reply || !MENTION.test(reply)) return reply;
  return reply
    .split(/(?<=[.!?؟\n])(?=\s|$)|(?<=\n)/u)
    .map(rewriteSentence)
    .join('');
}

/** Cheap test for the streaming gate: is a file number mentioned at all so far? */
export const mentionsFileNumber = (text: string): boolean => MENTION.test(text);
