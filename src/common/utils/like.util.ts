/**
 * Escape `%`, `_` and `\` so user input is matched LITERALLY inside a
 * LIKE/ILIKE pattern (backslash is Postgres's default LIKE escape character).
 * Without it a search for "50%" or "a_b" silently becomes a wildcard match.
 */
export const escapeLike = (raw: string): string =>
  raw.replace(/[\\%_]/g, '\\$&');

/** `%term%` — a literal substring pattern for ILIKE. */
export const containsPattern = (raw: string): string => `%${escapeLike(raw)}%`;
