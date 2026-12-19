import { Injectable, Logger } from '@nestjs/common';
import { createHash, randomUUID } from 'crypto';

import { AppRedisService } from '../../queue/app-redis.service';
import { cacheKeyPrefix } from '../../queue/queue.constants';

/**
 * Longest a turn lock may be held. A crashed instance never releases its lock,
 * so the TTL is what frees the conversation. It matches the request-claim stale
 * window (`AI_REQUEST_STALE_MS`, 3 min), past which a turn is presumed dead
 * anyway.
 */
export const AI_TURN_LOCK_TTL_MS_DEFAULT = 3 * 60_000;

/** A held lock. Pass it back to `release`; `null` means the turn was not admitted. */
export interface AiTurnLock {
  key: string;
  token: string;
}

/**
 * One AI turn at a time per conversation, across every API instance.
 *
 * WHY. Nothing stopped two turns of the same conversation from running at the
 * same time: a retry pressed while the first turn was still running, a second
 * browser tab, or a message buffered across a reconnect. Both read the same
 * history and the same booking draft, both could call the booking tools, and
 * both were paid for. The second answer often contradicted the first, and
 * selections written by one were overwritten by the other.
 *
 * HOW. A Redis `SET NX PX` per conversation (or, for a first message that has
 * no conversation yet, per principal), released with a compare-and-delete, so
 * a turn that outlived its TTL can never free a lock that a later turn now
 * holds.
 *
 * FAIL-OPEN. If Redis cannot be reached the turn runs, as it did before this
 * lock existed. The per-request claim (`ai_request_executions`) still stops an
 * exact duplicate; a degraded cache must not take the assistant down.
 */
@Injectable()
export class AiTurnLockService {
  private readonly logger = new Logger(AiTurnLockService.name);

  private static readonly RELEASE_SCRIPT = `
    if redis.call('GET', KEYS[1]) == ARGV[1] then
      return redis.call('DEL', KEYS[1])
    end
    return 0
  `;

  constructor(private readonly appRedis: AppRedisService) {}

  /**
   * Takes the lock for `scope` (tenant + conversation, or tenant + principal for
   * a first message). Returns the lock, `null` when another turn holds it, or a
   * no-op lock when Redis is unavailable (fail-open, logged).
   */
  async acquire(scope: string): Promise<AiTurnLock | null> {
    const key = this.keyFor(scope);
    const token = randomUUID();
    try {
      const result = await this.appRedis.rateLimiter.set(
        key,
        token,
        'PX',
        this.ttlMs(),
        'NX',
      );
      return result === 'OK' ? { key, token } : null;
    } catch (err) {
      this.logger.warn({
        event: 'ai.turn_lock.degraded',
        message: 'AI turn lock unavailable; running the turn unlocked',
        errorType: (err as Error)?.name,
      });
      return { key, token: '' };
    }
  }

  /** Frees the lock if this turn still holds it. Never throws. */
  async release(lock: AiTurnLock | null): Promise<void> {
    if (!lock || !lock.token) return;
    try {
      await this.appRedis.rateLimiter.eval(
        AiTurnLockService.RELEASE_SCRIPT,
        1,
        lock.key,
        lock.token,
      );
    } catch {
      // The TTL frees it.
    }
  }

  private ttlMs(): number {
    const n = Number(process.env.AI_TURN_LOCK_TTL_MS);
    return Number.isFinite(n) && n >= 1000 ? n : AI_TURN_LOCK_TTL_MS_DEFAULT;
  }

  private keyFor(scope: string): string {
    const hash = createHash('sha256').update(scope).digest('hex').slice(0, 40);
    return `${cacheKeyPrefix()}ai:turn-lock:${hash}`;
  }
}
