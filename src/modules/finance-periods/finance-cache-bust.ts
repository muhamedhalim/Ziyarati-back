import type { EntityManager, QueryRunner } from 'typeorm';

/**
 * Post-commit finance cache invalidation for PLAIN-FUNCTION write paths
 * (spec 018, plan §10 / internal-hooks §3). LEAF file.
 *
 * The write-path hooks (treasury movements, expense payments, compensation
 * entries, month close…) are plain functions over the caller's `EntityManager`
 * and must not depend on the analytics module (that would close a module
 * cycle). So they only SCHEDULE a bust here; the analytics module registers the
 * handler that performs it ({@link setFinanceCacheBustHandler}) and a TypeORM
 * transaction subscriber that flushes the schedule AFTER the outermost commit
 * and discards it on rollback ({@link flushFinanceCacheBust},
 * {@link discardFinanceCacheBust}).
 *
 * Busting before the commit would let a concurrent reader re-cache the
 * pre-change figures for a whole TTL; a missed bust is bounded by the 60 s
 * cache TTL, so a failure here can never produce a permanently stale figure.
 */

export type FinanceCacheBustHandler = (
  tenantId: string,
) => void | Promise<void>;

const pending = new WeakMap<QueryRunner, Set<string>>();
let handler: FinanceCacheBustHandler | null = null;

/** Registered once by the analytics module. Returns the previous handler (for tests). */
export function setFinanceCacheBustHandler(
  fn: FinanceCacheBustHandler | null,
): FinanceCacheBustHandler | null {
  const previous = handler;
  handler = fn;
  return previous;
}

function run(tenantId: string): void {
  if (!handler) return;
  try {
    const result = handler(tenantId);
    if (result && typeof (result as Promise<void>).catch === 'function') {
      (result as Promise<void>).catch(() => undefined);
    }
  } catch {
    /* best effort: the cache TTL bounds a missed bust */
  }
}

/**
 * Schedule a per-tenant finance cache bust for after the caller's transaction
 * commits. Outside a transaction the write has already been committed, so the
 * bust runs immediately. Safe to call many times per transaction (deduplicated).
 */
export function scheduleFinanceCacheBust(
  m: EntityManager,
  tenantId: string,
): void {
  const qr = m.queryRunner;
  if (qr?.isTransactionActive) {
    let set = pending.get(qr);
    if (!set) {
      set = new Set();
      pending.set(qr, set);
    }
    set.add(tenantId);
    return;
  }
  run(tenantId);
}

/** Called by the subscriber after the OUTERMOST commit. */
export function flushFinanceCacheBust(qr: QueryRunner): void {
  const set = pending.get(qr);
  if (!set) return;
  pending.delete(qr);
  for (const tenantId of set) run(tenantId);
}

/** Called by the subscriber after the OUTERMOST rollback. */
export function discardFinanceCacheBust(qr: QueryRunner): void {
  pending.delete(qr);
}
