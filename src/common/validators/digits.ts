/**
 * Arabic-Indic (U+0660–0669) and Extended Arabic-Indic / Persian (U+06F0–06F9)
 * digits → ASCII. Applied before validating any digit-only field so a value
 * typed on an Arabic keyboard is accepted once and stored one way.
 * Everything that is not one of those digits is returned untouched.
 */
export function toAsciiDigits(value: string): string {
  return value.replace(/[٠-٩۰-۹]/g, (c) => {
    const code = c.charCodeAt(0);
    return String(code >= 0x06f0 ? code - 0x06f0 : code - 0x0660);
  });
}
