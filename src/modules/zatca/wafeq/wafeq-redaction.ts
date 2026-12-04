const REDACTED = '[REDACTED]';

/**
 * Removes exact secret values (an OTP, an API key) from anything a provider sends back, wherever
 * it appears. Name-based log scrubbing cannot catch an OTP echoed inside an error sentence.
 */
export function scrubValues<T>(value: T, secrets: readonly string[]): T {
  const needles = secrets.filter((s) => s.length >= 4);
  if (needles.length === 0) return value;

  const walk = (v: unknown): unknown => {
    if (typeof v === 'string') {
      return needles.reduce((out, s) => out.split(s).join(REDACTED), v);
    }
    // A numeric echo of a numeric OTP.
    if (typeof v === 'number') {
      return needles.includes(String(v)) ? REDACTED : v;
    }
    if (Array.isArray(v)) return v.map(walk);
    if (v && typeof v === 'object') {
      return Object.fromEntries(
        Object.entries(v).map(([k, inner]) => [walk(k) as string, walk(inner)]),
      );
    }
    return v;
  };
  return walk(value) as T;
}
