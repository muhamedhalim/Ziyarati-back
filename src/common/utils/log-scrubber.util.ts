/**
 * Free-text scrubbing for anything that ends up in a log line, a stored failure
 * reason or a job `failedReason` (residency plan P7).
 *
 * `sanitize.util.ts` redacts by KEY NAME. That cannot catch an identifier
 * embedded in a STRING: a driver message such as `invalid input syntax for type
 * uuid: "0501234567"`, a provider error echoing a recipient address, a
 * presigned URL with its signature, or a patient's own words in a chat turn.
 * This module scrubs by VALUE SHAPE instead. It is deliberately conservative in
 * one direction only: when unsure, it removes. A log line that loses a number
 * is an inconvenience; one that keeps a national ID is an incident.
 *
 * It never throws and never returns more text than it was given (plus short
 * placeholder tokens), so it is safe on every error path.
 */

const MAX_SCRUB_INPUT = 10_000;
const DEFAULT_REASON_LENGTH = 500;

/** `[REDACTED]` is what `sanitize.util` already writes — keep one vocabulary. */
const R = '[REDACTED]';

// JWT: three base64url segments, the first two starting `eyJ` (a JSON header/payload).
const JWT_RE = /\beyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]*/g;

// `Authorization: Bearer abc` / `Basic abc` fragments pasted into an error.
const AUTH_SCHEME_RE = /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi;

// Signed-URL / credential query parameters. The name is kept so an operator can
// still see THAT a URL was signed; only the value goes.
const SECRET_QUERY_RE =
  /([?&](?:X-Amz-[A-Za-z0-9-]+|AWSAccessKeyId|Signature|Expires|sig|token|access_token|refresh_token|api[_-]?key|key|code)=)[^&\s"'<>)]+/gi;

const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+/g;

// A run of 9–19 digits, optionally grouped with single spaces or dashes and an
// optional leading `+`. Covers phone numbers (+9665…, 05…, 01…), national /
// Iqama / Egyptian IDs (10 and 14 digits) and card numbers (13–19). The lookarounds
// stop it biting into the middle of a UUID or a longer token.
// ASCII, Arabic-Indic (U+0660–0669) and Extended Arabic-Indic (U+06F0–06F9)
// digits: Gulf users routinely type a phone number or ID in Arabic numerals.
const DIGIT_CLASS = '[0-9\\u0660-\\u0669\\u06F0-\\u06F9]';
const DIGIT_RUN_RE = new RegExp(
  `(?<![\\w-])\\+?${DIGIT_CLASS}(?:[ -]?${DIGIT_CLASS}){8,18}(?![\\w-])`,
  'g',
);

// 13 digits starting with 1 is a millisecond epoch (2001–2033), not an
// identifier; timestamps in messages are worth keeping.
const EPOCH_MS_RE = /^1\d{12}$/;

// PostgreSQL driver detail that quotes row values. The column list may itself
// contain parentheses (`lower(full_name::text)`), so both parts are matched
// lazily up to the `)=(` separator and the phrase PostgreSQL ends the detail
// with (LSA-05); the fallback catches any shape the first one misses.
const PG_KEY_DETAIL_RE =
  /\bKey \(([^\n]{1,300}?)\)=\(([^\n]*?)\)(?=\s+(?:already exists|conflicts with|is not present|is still referenced|is duplicated)|\.?\s*$|\.\s)/gm;
const PG_KEY_DETAIL_FALLBACK_RE =
  /(\bKey \([^\n]*?\)=\()(?!\[REDACTED\]\))[^\n]*/g;
const PG_FAILING_ROW_RE = /\bFailing row contains \([^)]*\)/g;
const PG_INVALID_INPUT_RE =
  /(\binvalid input (?:syntax|value) for [^:"]*:\s*)"[^"]*"/gi;
const PG_QUOTED_VALUE_RE =
  /(\bvalue\s+)"[^"]*"(\s+(?:is out of range|too long|violates))/gi;

// ─── NPHIES additions (spec 020, T089) ─────────────────────────────────── //
// A FHIR fragment pasted into an error (a Bundle or any resource): everything from the opening of a JSON object
// that starts with a resourceType to the end of the line goes. Exact bytes are evidence, never log content.
const FHIR_FRAGMENT_RE = /\{\s*"resourceType"\s*:[^\n]*/g;
// Key material: a PEM block of any kind.
const PEM_BLOCK_RE =
  /-----BEGIN [A-Z ]+-----[\s\S]*?(?:-----END [A-Z ]+-----|$)/g;
// An insurance member id, facility licence number or national id next to the word that names it.
const NPHIES_IDENTIFIER_CONTEXT_RE =
  /(\b(?:member[ _-]?id|membership(?:[ _-]?(?:no|number))?|policy[ _-]?(?:no|number)|licen[cs]e(?:[ _-]?(?:no|number|value))?|national[ _-]?id|iqama(?:[ _-]?(?:no|number))?)\b"?\s*[:=]\s*"?)[^\s",;}&]+/gi;

// ─── LSA-05 additions ──────────────────────────────────────────────────── //
// Provider credentials a provider error can echo back.
const PROVIDER_KEY_RE =
  /\b(?:sk-(?:proj-|svcacct-|admin-)?[A-Za-z0-9_-]{16,}|sk_(?:live|test)_[A-Za-z0-9]{8,}|rk_(?:live|test)_[A-Za-z0-9]{8,}|whsec_[A-Za-z0-9]{8,}|(?:AKIA|ASIA)[A-Z0-9]{16}|gh[pousr]_[A-Za-z0-9]{20,}|xox[abprs]-[A-Za-z0-9-]{10,})/g;
// `Cookie:` / `Set-Cookie:` header text: the whole value goes.
const COOKIE_HEADER_RE = /\b(Set-Cookie|Cookie)(\s*[:=]\s*)[^\r\n]*/gi;
// A one-time code next to the word that names it (`OTP 482913`,
// `verification code: 4829`, `رمز التحقق ٤٨٢٩١٣`). Bare 4–8 digit numbers
// elsewhere — including a provider's `error code 131047` — are left alone.
const OTP_CONTEXT_RE = new RegExp(
  `(\\b(?:otp|one[- ]time|passcode|pin|verification)\\b|رمز|كود)([^0-9\\u0660-\\u0669\\n]{0,24})${DIGIT_CLASS}{4,8}(?![0-9])`,
  'gi',
);
// Phone numbers written with brackets or dots: `(059) 900-0113`, `059.900.0114`.
const FORMATTED_PHONE_RE =
  /(?<![\w.])(?:\+?\(\d{2,4}\)[ .-]?\d{2,4}[ .-]?\d{3,4}|\d{3}\.\d{3}\.\d{4})(?![\w.]|\.\d)/g;
// A bare 7–8 digit run (a local number without area code). Conservative by
// design: this module removes when unsure.
const SHORT_LOCAL_NUMBER_RE = new RegExp(
  `(?<![\\w.:-])${DIGIT_CLASS}{7,8}(?![\\w-]|[.:]${DIGIT_CLASS})`,
  'g',
);
// IPv4 in text. Private/loopback ranges are infrastructure and stay; a public
// address keeps its /24 only.
const IPV4_RE =
  /(?<![\w.])(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})(?![\w]|\.\d)/g;

function scrubIpv4(match: string, a: string, b: string, c: string): string {
  if ([a, b, c].some((o) => Number(o) > 255)) return match;
  const o1 = Number(a);
  const o2 = Number(b);
  const isPrivate =
    o1 === 10 ||
    o1 === 127 ||
    (o1 === 172 && o2 >= 16 && o2 <= 31) ||
    (o1 === 192 && o2 === 168) ||
    (o1 === 169 && o2 === 254);
  return isPrivate ? match : `${a}.${b}.${c}.0`;
}

/** Maps Arabic-Indic and Extended Arabic-Indic digits to ASCII; everything else is returned unchanged. */
export function toAsciiDigits(text: string): string {
  return text.replace(/[٠-٩۰-۹]/g, (c) => {
    const code = c.charCodeAt(0);
    return String(code >= 0x06f0 ? code - 0x06f0 : code - 0x0660);
  });
}

function scrubDigits(match: string): string {
  const digits = toAsciiDigits(match).replace(/\D/g, '');
  if (
    digits.length === 13 &&
    EPOCH_MS_RE.test(digits) &&
    !/[ +-]/.test(match)
  ) {
    return match;
  }
  return '[NUMBER]';
}

/**
 * Removes identifier-shaped substrings from free text. Input longer than
 * {@link MAX_SCRUB_INPUT} is truncated first so a pathological string cannot
 * make the scrubber itself a cost.
 */
export function scrubText(input: string): string {
  if (typeof input !== 'string' || input.length === 0) return input;
  let out =
    input.length > MAX_SCRUB_INPUT
      ? `${input.slice(0, MAX_SCRUB_INPUT)}…[truncated]`
      : input;

  out = out
    // `%2B966…` hides the `+` behind a word character (`B`), which defeats
    // the digit look-behind; decode it first (LSA-05).
    .replace(/%2B(?=[0-9])/gi, '+')
    .replace(FHIR_FRAGMENT_RE, '[FHIR]')
    .replace(PEM_BLOCK_RE, '[KEY-MATERIAL]')
    .replace(NPHIES_IDENTIFIER_CONTEXT_RE, `$1${R}`)
    .replace(PG_KEY_DETAIL_RE, `Key ($1)=([REDACTED])`)
    .replace(PG_KEY_DETAIL_FALLBACK_RE, `$1[REDACTED])`)
    .replace(PG_FAILING_ROW_RE, 'Failing row contains ([REDACTED])')
    .replace(PG_INVALID_INPUT_RE, `$1"${R}"`)
    .replace(PG_QUOTED_VALUE_RE, `$1"${R}"$2`)
    .replace(JWT_RE, '[JWT]')
    .replace(AUTH_SCHEME_RE, `$1 ${R}`)
    .replace(SECRET_QUERY_RE, `$1${R}`)
    .replace(PROVIDER_KEY_RE, '[SECRET]')
    .replace(COOKIE_HEADER_RE, `$1$2${R}`)
    .replace(EMAIL_RE, '[EMAIL]')
    .replace(OTP_CONTEXT_RE, `$1$2[OTP]`)
    .replace(IPV4_RE, scrubIpv4)
    .replace(FORMATTED_PHONE_RE, '[NUMBER]')
    .replace(DIGIT_RUN_RE, scrubDigits)
    .replace(SHORT_LOCAL_NUMBER_RE, '[NUMBER]');
  return out;
}

/** True if scrubbing would change the text — used by tests and counters. */
export function containsIdentifier(input: string): boolean {
  return scrubText(input) !== input;
}

/**
 * A failure reason that is safe to put in Redis, a DLQ envelope, an
 * `email_logs.error` column or a log line: scrubbed and length-capped.
 * Accepts whatever a `catch` clause or a provider result hands over.
 */
export function scrubFailureReason(
  reason: unknown,
  maxLength = DEFAULT_REASON_LENGTH,
): string {
  let text: string;
  if (reason instanceof Error) text = reason.message;
  else if (typeof reason === 'string') text = reason;
  else if (reason === undefined || reason === null) text = 'unknown';
  else {
    try {
      text = JSON.stringify(reason) ?? 'unknown';
    } catch {
      text = 'unserializable failure reason';
    }
  }
  const scrubbed = scrubText(text);
  return scrubbed.length > maxLength
    ? `${scrubbed.slice(0, maxLength)}…`
    : scrubbed;
}

export interface ScrubbedError {
  name: string;
  message: string;
  stack?: string;
}

/** `{name, message, stack}` of an error with message and stack scrubbed. */
export function scrubError(err: unknown): ScrubbedError {
  if (err instanceof Error) {
    return {
      name: err.name,
      message: scrubText(err.message),
      stack: err.stack ? scrubText(err.stack) : undefined,
    };
  }
  return { name: 'NonError', message: scrubFailureReason(err) };
}

const SECRET_KEY_RE =
  /password|secret|token|authorization|apikey|api_key|cookie|cvv|cvc|iban|cardnumber|creditcard|accountnumber|nationalid|national_id|ssn|email|phone|fullname|full_name|dateofbirth|date_of_birth|chronic|content|notes?|text|prompt|reply|body|diagnos|symptom|medication|allerg/i;

/** A body key that is a plain identifier (a DTO field name), not user-chosen text. */
const BODY_KEY_RE = /^[A-Za-z][A-Za-z0-9_]{0,40}$/;

/**
 * Shape-only view of a request body for the error log: which fields were sent,
 * their type and length, never their text. Values whose KEY is sensitive are
 * shown as `[REDACTED]`. Booleans are kept; numbers are NOT (LSA-07: a phone
 * sent as a number, a weight or a blood-pressure reading is a value, not a
 * shape) and become `[number]`. A key that is not a plain identifier — e.g. a
 * user-defined map keyed by a symptom or a name — becomes `[key:N]`.
 * Depth and breadth are capped.
 */
export function summarizeBodyForLog(value: unknown, depth = 0): unknown {
  if (value === null || value === undefined) return value;
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') return '[number]';
  if (typeof value === 'string') return `[string:${value.length}]`;
  if (typeof value !== 'object') return `[${typeof value}]`;
  if (depth >= 4) return '[Truncated]';

  if (Array.isArray(value)) {
    const head = value
      .slice(0, 5)
      .map((v) => summarizeBodyForLog(v, depth + 1));
    return value.length > 5 ? [...head, `[+${value.length - 5} more]`] : head;
  }

  const out: Record<string, unknown> = {};
  const entries = Object.entries(value as Record<string, unknown>);
  let opaque = 0;
  for (const [key, val] of entries.slice(0, 50)) {
    const safeKey = BODY_KEY_RE.test(key) ? key : `[key:${++opaque}]`;
    out[safeKey] = SECRET_KEY_RE.test(key)
      ? R
      : summarizeBodyForLog(val, depth + 1);
  }
  if (entries.length > 50) out['[more]'] = entries.length - 50;
  return out;
}

/**
 * Shared detection patterns, exported as SOURCE strings so every consumer builds
 * its own `RegExp` (a shared `/g` regex carries `lastIndex` state between calls).
 * The AI minimiser reuses them so that "what counts as a phone number or an
 * email" has exactly one definition.
 */
export const DIGIT_RUN_SOURCE = DIGIT_RUN_RE.source;
export const EMAIL_SOURCE = EMAIL_RE.source;
export const EPOCH_MS_SOURCE = EPOCH_MS_RE.source;
