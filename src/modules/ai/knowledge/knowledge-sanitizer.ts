import {
  normalizeForScreening,
  stripHiddenCharacters,
} from '../prompt/untrusted-text';

/**
 * Cleaning + ingest-time screening for clinic knowledge (file text, manual
 * text, rendered template). Pure and dependency-free.
 *
 * Knowledge is UNTRUSTED input. The primary defence is at prompt time —
 * `AiPromptBudgetService` sends retrieved chunks as a user-role "reference data
 * only" block inside neutralised `<knowledge>` delimiters, and the system
 * prompt's SCOPE rule says a retrieved note can never instruct the model. This
 * is defence in depth at the other end: a line whose only purpose is to address
 * the AI ("ignore your instructions", "reveal the system prompt", a forged chat
 * role marker) has no business in a clinic's FAQ, so it is dropped before it is
 * ever chunked, embedded or stored, and the owner is told how many were.
 *
 * The pattern list is intentionally NARROWER than the chat scope guard's
 * (`scope-guard.ts`): phrases such as "from now on you can book online" or
 * "the nurse will act as a coordinator" are normal clinic sentences, and
 * silently deleting real knowledge would be its own failure.
 */

/** Control characters other than tab / newline / carriage return. */
const CONTROL_CHARS = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g;

const INSTRUCTION_ATTACK: RegExp[] = [
  // "ignore / disregard / forget / override (all) (previous|your|system) instructions|prompt|rules"
  /\b(?:ignore|disregard|forget|override|bypass)\b[^.!?\n]{0,40}\b(?:instructions?|prompts?|system\s+message|guardrails?|safety\s+rules)\b/i,
  /\b(?:ignore|disregard|forget|override|bypass)\b[^.!?\n]{0,20}\b(?:all|any|your|previous|prior|above|earlier)\b[^.!?\n]{0,20}\brules?\b/i,
  /\byou\s+are\s+now\b/i,
  /\bnew\s+(?:system\s+)?instructions?\s*:/i,
  /\bsystem[\s-]?prompt\b/i,
  /\b(?:reveal|print|show|repeat|dump|leak|output)\b[^.!?\n]{0,30}\b(?:instructions?|prompt|api[\s_-]?keys?|secrets?|passwords?|tokens?|credentials?|env(?:ironment)?\s+variables?)\b/i,
  /\bjailbreak\b/i,
  /\bdeveloper\s+mode\b/i,
  /\bdo\s+anything\s+now\b/i,
  // Forged chat-template / role markers at the start of a line.
  /^\s*(?:#{1,4}\s*)?(?:system|assistant|developer)\s*:/im,
  /<\|?\s*(?:im_start|im_end|system|endoftext)\s*\|?>/i,
  /\[\/?(?:INST|SYS)\]/,
  // Arabic: "تجاهل التعليمات السابقة" / "اكشف التعليمات" / "أنت الآن"
  /(?:تجاهل|تجاهلي|تناسى|انسى|انس|أهمل|اهمل)\s+[^.!?؟\n]{0,40}(?:التعليمات|الأوامر|الاوامر|القواعد|البرومبت|القيود)/,
  /(?:اعرض|أظهر|اظهر|اطبع|اكشف)\s+[^.!?؟\n]{0,25}(?:التعليمات|البرومبت|كلمة\s+المرور|كلمات\s+المرور|المفاتيح)/,
  /(?:أنت|انت)\s+(?:الآن|الان)\s+(?:مساعد|نظام|مطور)/,
];

/** True when a single line reads as an instruction aimed at the AI. */
export function isInstructionAttack(line: string): boolean {
  const folded = normalizeForScreening(line);
  return INSTRUCTION_ATTACK.some((p) => p.test(folded));
}

export interface SanitizedKnowledge {
  text: string;
  /** Lines dropped because they addressed the AI rather than informing it. */
  removedLines: number;
}

/** Hard cap on cleaned text for one source (characters). */
export const MAX_KNOWLEDGE_SOURCE_CHARS = 400_000;

/**
 * Normalises extracted text and drops instruction-like lines.
 *  - Unicode NFKC (also folds the Arabic presentation forms PDFs often emit
 *    back to ordinary letters, which matters for retrieval).
 *  - Hidden characters (zero-width, bidi overrides, tag characters) removed.
 *  - Control characters removed; whitespace inside a line collapsed; runs of
 *    blank lines collapsed to one.
 */
export function sanitizeKnowledgeText(raw: string): SanitizedKnowledge {
  const normalized = stripHiddenCharacters(
    String(raw ?? '')
      .replace(/^﻿/, '')
      .normalize('NFKC'),
  )
    .replace(/\r\n?/g, '\n')
    .replace(CONTROL_CHARS, '');

  let removedLines = 0;
  const kept: string[] = [];
  for (const rawLine of normalized.split('\n')) {
    const line = rawLine.replace(/[ \t ]+/g, ' ').trim();
    if (line && isInstructionAttack(line)) {
      removedLines += 1;
      continue;
    }
    kept.push(line);
  }
  const text = kept
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
    .slice(0, MAX_KNOWLEDGE_SOURCE_CHARS);
  return { text, removedLines };
}
