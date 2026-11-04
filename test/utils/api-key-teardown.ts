/**
 * Teardown for a test tenant's API keys.
 *
 * `api_logs.api_key_id -> api_keys.id` is `ON DELETE NO ACTION` (migration 1730004000000): a key that has
 * request-log rows cannot be deleted, deliberately — the log is the per-key usage record. Request logging
 * is also fire-and-forget: `ApiLoggingInterceptor` and the API-key guards `INSERT` AFTER the response has
 * been sent, so a row for the very last HTTP call of a suite can still be in flight when `afterAll` starts.
 * Teardown that runs `DELETE FROM api_logs` and then `DELETE FROM api_keys` therefore has a window in which
 * that late row commits between the two statements and the second one fails with
 * `FK_api_logs_api_key_id` (CI run 41714356744: every test passed, the suite failed in `afterAll`).
 *
 * This helper closes the window the only way that is race-free without touching production behaviour or
 * the constraint: after every blocked attempt it sweeps the logs again and retries the key delete. It
 * retries ONLY that one constraint — any other failure is rethrown at once, and a log row that keeps
 * arriving past the last attempt still fails loudly, naming the constraint.
 */
import type { DataSource } from 'typeorm';

export const API_LOG_KEY_FK = 'FK_api_logs_api_key_id';

export interface DeleteTenantApiKeysOptions {
  /** Total tries (default 6). */
  attempts?: number;
  /** Pause between a blocked attempt and the next (default 150 ms) — lets an in-flight INSERT land. */
  retryDelayMs?: number;
}

const isApiLogKeyFkViolation = (error: unknown): boolean => {
  const e = error as {
    code?: string;
    constraint?: string;
    driverError?: { code?: string; constraint?: string };
  };
  const code = e?.driverError?.code ?? e?.code;
  const constraint = e?.driverError?.constraint ?? e?.constraint;
  return code === '23503' && constraint === API_LOG_KEY_FK;
};

/** Deletes `tenantId`'s API keys and the `api_logs` rows that reference them. Tenant-scoped; idempotent. */
export async function deleteTenantApiKeys(
  ds: Pick<DataSource, 'query'>,
  tenantId: string,
  options: DeleteTenantApiKeysOptions = {},
): Promise<void> {
  const attempts = Math.max(1, options.attempts ?? 6);
  const retryDelayMs = options.retryDelayMs ?? 150;

  for (let attempt = 1; ; attempt++) {
    // Both statements are bound to this tenant: the key's log rows carry the key's own tenant.
    await ds.query(`DELETE FROM api_logs WHERE "tenantId" = $1`, [tenantId]);
    try {
      await ds.query(`DELETE FROM api_keys WHERE "tenantId" = $1`, [tenantId]);
      return;
    } catch (error) {
      if (!isApiLogKeyFkViolation(error) || attempt >= attempts) throw error;
      await new Promise((resolve) => setTimeout(resolve, retryDelayMs));
    }
  }
}
