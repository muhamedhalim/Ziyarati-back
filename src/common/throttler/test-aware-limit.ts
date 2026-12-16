/**
 * The one test-environment relaxation for rate limits (architecture audit
 * 2026-12, S-14). Under Jest (`NODE_ENV=test`) every request of a spec file
 * lands in one shared bucket, so a production ceiling would trip on the suite's
 * own bursts instead of the assertions it exists to prove. Outside tests the
 * configured limit is returned unchanged; this can never change a production
 * ceiling.
 *
 * Evaluated when a throttle constant is declared (module load), exactly like
 * the inline `NODE_ENV === 'test' ? 1_000_000 : n` copies it replaces.
 */
export const TEST_RELAXED_LIMIT = 1_000_000;

export function isTestEnvironment(): boolean {
  return process.env.NODE_ENV === 'test';
}

/** `limit` in every environment except tests, where it is effectively unlimited. */
export function testAwareLimit(limit: number): number {
  return isTestEnvironment() ? TEST_RELAXED_LIMIT : limit;
}
