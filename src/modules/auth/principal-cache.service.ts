import {
  Injectable,
  Logger,
  OnApplicationBootstrap,
  OnModuleDestroy,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Redis } from 'ioredis';
// DataSource must be a VALUE import: Nest resolves the constructor parameter from emitted metadata,
// and `import type` erases it (the service then fails to boot with "can't resolve dependencies").
import { DataSource } from 'typeorm';
import type {
  EntitySubscriberInterface,
  InsertEvent,
  RemoveEvent,
  SoftRemoveEvent,
  RecoverEvent,
  UpdateEvent,
  TransactionCommitEvent,
  TransactionRollbackEvent,
  QueryRunner,
} from 'typeorm';

import { cacheConnectionOptions } from '../../queue/redis.config';
import type { AuthenticatedUser } from './interfaces/authenticated-user.interface';
import type { Tenant } from '../../entities/SaaS-Core/Tenant';

/** Redis pub/sub channel every replica listens on for principal invalidations. */
export const PRINCIPAL_INVALIDATION_CHANNEL = 'ziyara:principal:invalidated';

export interface CachedPrincipal {
  principal: AuthenticatedUser;
  tenant: Tenant | null;
}

/** Tables whose rows feed `AuthService.loadPrincipal`. */
const PRINCIPAL_TABLES = new Set([
  'users',
  'user_roles',
  'roles',
  'role_permissions',
  'permissions',
  'tenants',
]);

const ALL = '*';

/**
 * Short-lived cache of the authenticated principal (user + roles + permissions + tenant row) that
 * `JwtStrategy` resolves on EVERY authenticated HTTP request (perf/cost audit P1-3, DB-2).
 *
 * SAFETY MODEL (same shape as `AccessCacheService`, plan §16):
 *
 *  1. **Changes invalidate it, the TTL only backstops.** This class is also a TypeORM entity
 *     subscriber for the six tables the principal is built from (users, user_roles, roles,
 *     role_permissions, permissions, tenants). Any insert/update/remove/soft-remove/recover through
 *     the ORM or a query builder drops the affected entries - and, via Redis pub/sub, on every other
 *     replica - AFTER the transaction commits. Dropping before the commit would let a concurrent
 *     request re-cache the pre-change row and keep it for a whole TTL, so pending invalidations
 *     are held per query runner until `afterTransactionCommit` and discarded on rollback. A load
 *     that was already in flight when an invalidation fires is not stored (generation check).
 *     No application code writes these tables with raw SQL (checked); migrations and seeds do, and
 *     they run before traffic or are bounded by the TTL.
 *  2. **The TTL bounds anything missed.** Default 15 s; `PRINCIPAL_CACHE_TTL_MS<=0` switches the
 *     cache off with no code change.
 *  3. **Failure resolves fresh, never open.** A miss, expiry, Redis outage or any error here means
 *     the caller loads from the database. Only successful loads are cached - an inactive/missing
 *     user throws and is therefore never cached.
 *  4. **Scope.** Only the HTTP guard path (`buildAuthenticatedUserWithTenant`) uses it. Session
 *     liveness (`isSessionLive`) is NOT cached, so logout / revoke-all / password change still take
 *     effect on the next request. WebSocket, MFA, worker and WhatsApp-actor lookups stay uncached.
 */
@Injectable()
export class PrincipalCacheService
  implements EntitySubscriberInterface, OnApplicationBootstrap, OnModuleDestroy
{
  private readonly logger = new Logger('PrincipalCache');
  private readonly ttlMs: number;
  private readonly enabled: boolean;
  private static readonly MAX_ENTRIES = 5_000;

  private readonly entries = new Map<
    string,
    { value: CachedPrincipal; expiresAt: number }
  >();
  /** Bumped by every invalidation; a load that began before a bump is not stored. */
  private generation = 0;
  /** Invalidations waiting for their transaction to commit, per query runner. */
  private readonly pending = new WeakMap<QueryRunner, Set<string>>();

  private publisher?: Redis;
  private subscriber?: Redis;

  constructor(
    private readonly config: ConfigService,
    dataSource: DataSource,
  ) {
    const ttl = Number(
      this.config.get<string>('PRINCIPAL_CACHE_TTL_MS') ?? 15_000,
    );
    this.ttlMs = Number.isFinite(ttl) ? ttl : 15_000;
    this.enabled = this.ttlMs > 0;
    if (!this.enabled) {
      this.logger.log(
        'Principal cache DISABLED (PRINCIPAL_CACHE_TTL_MS <= 0) - every request loads the principal fresh.',
      );
      return;
    }
    // The documented way to register a DI-built subscriber with TypeORM.
    if (Array.isArray(dataSource?.subscribers)) {
      dataSource.subscribers.push(this);
    }
  }

  // ----------------------------------------------------------------------- //
  // Cache API
  // ----------------------------------------------------------------------- //

  /**
   * Returns the cached principal for a user, or loads, caches and returns it.
   * `load` errors propagate untouched and are never cached.
   */
  async getOrLoad(
    userId: string,
    load: () => Promise<CachedPrincipal>,
  ): Promise<CachedPrincipal> {
    if (!this.enabled) return load();
    const hit = this.entries.get(userId);
    if (hit) {
      if (hit.expiresAt > Date.now()) return this.copy(hit.value);
      this.entries.delete(userId);
    }
    const startedAt = this.generation;
    const fresh = await load();
    if (startedAt === this.generation) this.store(userId, fresh);
    return fresh;
  }

  /** Drops one user's entry here and on every replica. */
  invalidateUser(userId: string): void {
    this.dropLocal(userId);
    this.publish(userId);
  }

  /** Drops everything here and on every replica (role/permission/tenant changes). */
  invalidateAll(): void {
    this.dropLocal(ALL);
    this.publish(ALL);
  }

  private store(userId: string, value: CachedPrincipal): void {
    if (this.entries.size >= PrincipalCacheService.MAX_ENTRIES) {
      const oldest = this.entries.keys().next();
      if (!oldest.done) this.entries.delete(oldest.value);
    }
    this.entries.set(userId, {
      value: this.copy(value),
      expiresAt: Date.now() + this.ttlMs,
    });
  }

  /** Callers get their own arrays/objects: a guard mutating its principal must not poison the cache. */
  private copy(v: CachedPrincipal): CachedPrincipal {
    return {
      principal: {
        ...v.principal,
        roles: [...v.principal.roles],
        permissions: [...v.principal.permissions],
      },
      tenant: v.tenant ? ({ ...v.tenant } as Tenant) : null,
    };
  }

  private dropLocal(key: string): void {
    this.generation += 1;
    if (key === ALL) this.entries.clear();
    else this.entries.delete(key);
  }

  // ----------------------------------------------------------------------- //
  // TypeORM subscriber: invalidate on committed changes
  // ----------------------------------------------------------------------- //

  afterInsert(event: InsertEvent<unknown>): void {
    this.note(event.metadata?.tableName, event.entity, event.queryRunner);
  }
  afterUpdate(event: UpdateEvent<unknown>): void {
    this.note(
      event.metadata?.tableName,
      event.entity ?? event.databaseEntity,
      event.queryRunner,
    );
  }
  afterRemove(event: RemoveEvent<unknown>): void {
    this.note(
      event.metadata?.tableName,
      event.entity ?? event.databaseEntity,
      event.queryRunner,
    );
  }
  afterSoftRemove(event: SoftRemoveEvent<unknown>): void {
    this.note(
      event.metadata?.tableName,
      event.entity ?? event.databaseEntity,
      event.queryRunner,
    );
  }
  afterRecover(event: RecoverEvent<unknown>): void {
    this.note(
      event.metadata?.tableName,
      event.entity ?? event.databaseEntity,
      event.queryRunner,
    );
  }

  // TypeORM also broadcasts these when a nested transaction (SAVEPOINT) is released or rolled back.
  // Only the outermost COMMIT/ROLLBACK ends the transaction (`isTransactionActive` turns false), so
  // only then are pending invalidations applied or discarded. An inner rollback keeps them: dropping
  // an entry that did not need dropping is harmless, keeping a stale one is not.
  afterTransactionCommit(event: TransactionCommitEvent): void {
    if (event.queryRunner.isTransactionActive) return;
    const keys = this.pending.get(event.queryRunner);
    if (!keys) return;
    this.pending.delete(event.queryRunner);
    this.flush(keys);
  }

  afterTransactionRollback(event: TransactionRollbackEvent): void {
    if (event.queryRunner.isTransactionActive) return;
    this.pending.delete(event.queryRunner);
  }

  private note(
    table: string | undefined,
    entity: unknown,
    queryRunner: QueryRunner | undefined,
  ): void {
    if (!this.enabled || !table || !PRINCIPAL_TABLES.has(table)) return;
    // A users row with a known id only affects that user; every other table (or an id-less query
    // builder update) can affect many users, so drop everything - the cache is cheap to refill.
    const id = (entity as { id?: unknown } | undefined)?.id;
    const key = table === 'users' && typeof id === 'string' ? id : ALL;
    // Bump now so a load racing this write cannot be stored; the entries themselves go on commit.
    this.generation += 1;
    if (queryRunner?.isTransactionActive) {
      let set = this.pending.get(queryRunner);
      if (!set) {
        set = new Set();
        this.pending.set(queryRunner, set);
      }
      set.add(key);
      return;
    }
    this.flush(new Set([key]));
  }

  private flush(keys: Set<string>): void {
    if (keys.has(ALL)) {
      this.invalidateAll();
      return;
    }
    for (const k of keys) this.invalidateUser(k);
  }

  // ----------------------------------------------------------------------- //
  // Cross-replica invalidation (best-effort; the TTL still bounds staleness)
  // ----------------------------------------------------------------------- //

  async onApplicationBootstrap(): Promise<void> {
    if (!this.enabled) return;
    const options = cacheConnectionOptions(this.config);
    const publisher = new Redis({ ...options, lazyConnect: true });
    const subscriber = new Redis({ ...options, lazyConnect: true });
    try {
      for (const [client, label] of [
        [publisher, 'publisher'],
        [subscriber, 'subscriber'],
      ] as const) {
        client.on('error', (err: Error) =>
          this.logger.warn(
            `principal invalidation ${label} error: ${err.message} - the ${this.ttlMs}ms TTL still bounds staleness.`,
          ),
        );
      }
      subscriber.on('message', (channel: string, payload: string) => {
        if (channel === PRINCIPAL_INVALIDATION_CHANNEL)
          this.dropLocal(payload);
      });
      await Promise.all([publisher.connect(), subscriber.connect()]);
      await subscriber.subscribe(PRINCIPAL_INVALIDATION_CHANNEL);
      this.publisher = publisher;
      this.subscriber = subscriber;
      this.logger.log(
        `Principal invalidation subscribed on "${PRINCIPAL_INVALIDATION_CHANNEL}" (ttl=${this.ttlMs}ms)`,
      );
    } catch (err) {
      await this.quiet(publisher, subscriber);
      this.logger.warn(
        `Cross-replica principal invalidation unavailable (${(err as Error)?.message}) - ` +
          `falling back to the ${this.ttlMs}ms per-process TTL.`,
      );
    }
  }

  async onModuleDestroy(): Promise<void> {
    await this.quiet(this.publisher, this.subscriber);
    this.publisher = undefined;
    this.subscriber = undefined;
  }

  private async quiet(...clients: (Redis | undefined)[]): Promise<void> {
    await Promise.all(
      clients.filter(Boolean).map(async (client) => {
        await client!.quit().catch(() => undefined);
        client!.disconnect();
      }),
    );
  }

  private publish(key: string): void {
    if (!this.publisher) return;
    this.publisher
      .publish(PRINCIPAL_INVALIDATION_CHANNEL, key)
      .catch((err: Error) =>
        this.logger.warn(
          `principal invalidation publish failed for "${key}" (${err.message}) - other replicas self-heal within the TTL.`,
        ),
      );
  }
}
