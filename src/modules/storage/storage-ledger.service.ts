import { Injectable, Logger } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource, EntityManager } from 'typeorm';

import { AppError, ErrorCode } from '../../common/errors';

/**
 * Whether an upload is refused when it would push the clinic over its plan:
 *  - `enforce` — a clinic-initiated upload (customer files, knowledge files, WhatsApp media…).
 *  - `exempt`  — an object the SYSTEM writes on the clinic's behalf, or one that must succeed
 *                regardless of billing (verification documents before approval, the clinic logo,
 *                generated report exports). It is still COUNTED, only never refused.
 */
export type StorageQuotaMode = 'enforce' | 'exempt';

/** The byte ceiling that applies to a clinic right now, or null when none does. */
export interface StorageCap {
  limit: number;
  /** The plan column (or platform setting) that binds — for the error message. */
  limitColumn: string;
}

/**
 * Supplied by the billing module (which owns plans, overrides and purchased
 * capacity); the storage module cannot import it without a cycle.
 */
export type StorageCapResolver = (
  tenantId: string,
  manager: EntityManager,
) => Promise<StorageCap | null>;

export interface ReserveInput {
  tenantId: string;
  key: string;
  size: number;
  docType?: string;
  sha256?: string;
  quota: StorageQuotaMode;
}

export interface LedgerRow {
  storage_key: string;
  size_bytes: string;
  state: 'RESERVED' | 'LIVE' | 'DELETED';
}

/**
 * The per-tenant storage ledger (SUB-09): what the SERVER actually put in the bucket.
 *
 * Every number here comes from the bytes `StorageService` held in memory when it
 * wrote the object, or from the object store itself (HEAD / LIST during
 * reconciliation) — never from a size a client declared.
 *
 * Concurrency: the per-tenant `tenant_storage_usage` row is the mutex. `reserve`
 * takes it `FOR UPDATE`, checks the cap against the running total, records the
 * object and bumps the total in the same transaction, so N concurrent uploads at
 * the limit admit exactly what fits.
 *
 * Idempotency: the object key is the identity. Reserving, backfilling or deleting
 * the same key twice changes the total once.
 *
 * Failure model: the bytes are reserved BEFORE the PUT. A failed PUT releases
 * them; a crash between reserve and PUT leaves a RESERVED row that
 * {@link StorageLedgerReconcileService.sweepReservations} resolves against the bucket.
 */
@Injectable()
export class StorageLedgerService {
  private readonly logger = new Logger(StorageLedgerService.name);
  private capResolver: StorageCapResolver | null = null;

  constructor(@InjectDataSource() private readonly dataSource: DataSource) {}

  /** Wired once at boot by the billing module. Without it uploads are counted but never refused. */
  setCapResolver(resolver: StorageCapResolver): void {
    this.capResolver = resolver;
  }

  /**
   * Reserve `size` bytes for `key`. Throws USAGE_LIMIT_EXCEEDED (nothing recorded)
   * when `quota` is `enforce` and the clinic would exceed its cap. A repeat call
   * for a key that is already counted is a no-op.
   */
  async reserve(input: ReserveInput): Promise<void> {
    const { tenantId, key, size } = input;
    if (!Number.isSafeInteger(size) || size < 0) {
      throw new Error(`storage ledger: invalid size ${size}`);
    }
    await this.dataSource.transaction(async (manager) => {
      const used = await this.lockUsage(manager, tenantId);
      const existing: { state: string }[] = await manager.query(
        `SELECT "state" FROM "tenant_storage_objects" WHERE "storage_key" = $1 FOR UPDATE`,
        [key],
      );
      if (existing[0] && existing[0].state !== 'DELETED') return;

      if (input.quota === 'enforce' && this.capResolver) {
        const cap = await this.capResolver(tenantId, manager);
        if (cap && used + size > cap.limit) {
          throw new AppError(ErrorCode.USAGE_LIMIT_EXCEEDED, {
            message: `Storage limit reached (${used}/${cap.limit} bytes)`,
            publicContext: {
              limit: cap.limitColumn,
              current: used,
              max: cap.limit,
              requested: size,
            },
          });
        }
      }

      await manager.query(
        `INSERT INTO "tenant_storage_objects"
           ("storage_key", "tenant_id", "size_bytes", "state", "source", "doc_type", "sha256")
         VALUES ($1, $2, $3, 'RESERVED', 'upload', $4, $5)
         ON CONFLICT ("storage_key") DO UPDATE
           SET "size_bytes" = EXCLUDED."size_bytes", "state" = 'RESERVED', "deleted_at" = NULL,
               "created_at" = now(), "confirmed_at" = NULL
         WHERE "tenant_storage_objects"."state" = 'DELETED'`,
        [key, tenantId, size, input.docType ?? null, input.sha256 ?? null],
      );
      await this.addUsage(manager, tenantId, size, 1);
    });
  }

  /** The PUT succeeded: the reserved bytes are now a live object. */
  async confirm(key: string): Promise<void> {
    await this.dataSource.query(
      `UPDATE "tenant_storage_objects"
          SET "state" = 'LIVE', "confirmed_at" = now()
        WHERE "storage_key" = $1 AND "state" = 'RESERVED'`,
      [key],
    );
  }

  /** The PUT failed: give the reserved bytes back. Only a still-RESERVED row is released. */
  async release(key: string): Promise<void> {
    await this.dataSource.transaction(async (manager) => {
      const rows = this.rows<{ tenant_id: string; size_bytes: string }>(
        await manager.query(
          `DELETE FROM "tenant_storage_objects"
            WHERE "storage_key" = $1 AND "state" = 'RESERVED'
          RETURNING "tenant_id", "size_bytes"`,
          [key],
        ),
      );
      const row = rows[0];
      if (!row) return;
      await this.lockUsage(manager, row.tenant_id);
      await this.addUsage(manager, row.tenant_id, -Number(row.size_bytes), -1);
    });
  }

  /**
   * The object is gone from the bucket. Idempotent: only an object that was still
   * counted decrements the total. An object the ledger never knew about (it
   * predates the ledger and the backfill has not reached it) gets a zero-byte
   * tombstone so a backfill that listed it earlier cannot resurrect it.
   */
  async recordDeleted(key: string, tenantId: string): Promise<void> {
    await this.dataSource.transaction(async (manager) => {
      await this.lockUsage(manager, tenantId);
      const rows = this.rows<{ size_bytes: string }>(
        await manager.query(
          `UPDATE "tenant_storage_objects"
              SET "state" = 'DELETED', "deleted_at" = now()
            WHERE "storage_key" = $1 AND "tenant_id" = $2 AND "state" <> 'DELETED'
          RETURNING "size_bytes"`,
          [key, tenantId],
        ),
      );
      if (rows[0]) {
        await this.addUsage(manager, tenantId, -Number(rows[0].size_bytes), -1);
        return;
      }
      await manager.query(
        `INSERT INTO "tenant_storage_objects"
           ("storage_key", "tenant_id", "size_bytes", "state", "source", "deleted_at")
         VALUES ($1, $2, 0, 'DELETED', 'upload', now())
         ON CONFLICT ("storage_key") DO NOTHING`,
        [key, tenantId],
      );
    });
  }

  /** Offboarding purged the whole prefix: nothing of this tenant is stored any more. */
  async clearTenant(tenantId: string): Promise<void> {
    await this.dataSource.transaction(async (manager) => {
      await this.lockUsage(manager, tenantId);
      await manager.query(
        `UPDATE "tenant_storage_objects"
            SET "state" = 'DELETED', "deleted_at" = now()
          WHERE "tenant_id" = $1 AND "state" <> 'DELETED'`,
        [tenantId],
      );
      await manager.query(
        `UPDATE "tenant_storage_usage"
            SET "bytes" = 0, "objects" = 0, "updated_at" = now()
          WHERE "tenant_id" = $1`,
        [tenantId],
      );
    });
  }

  /**
   * Bring objects that already exist in the bucket into the ledger. Idempotent
   * and resumable: a key that is already known (live, or deleted since) is skipped,
   * so re-running over the same listing changes nothing.
   */
  async backfillBatch(
    tenantId: string,
    items: readonly { key: string; size: number }[],
  ): Promise<{ inserted: number; bytes: number }> {
    if (items.length === 0) return { inserted: 0, bytes: 0 };
    return this.dataSource.transaction(async (manager) => {
      await this.lockUsage(manager, tenantId);
      const rows = this.rows<{ size_bytes: string }>(
        await manager.query(
          `INSERT INTO "tenant_storage_objects"
             ("storage_key", "tenant_id", "size_bytes", "state", "source", "confirmed_at")
           SELECT k, $1::uuid, s, 'LIVE', 'backfill', now()
             FROM unnest($2::text[], $3::bigint[]) AS t(k, s)
            WHERE left(k, 37) = $1::text || '/'
           ON CONFLICT ("storage_key") DO NOTHING
           RETURNING "size_bytes"`,
          [tenantId, items.map((i) => i.key), items.map((i) => i.size)],
        ),
      );
      const bytes = rows.reduce((sum, r) => sum + Number(r.size_bytes), 0);
      if (rows.length > 0) {
        await this.addUsage(manager, tenantId, bytes, rows.length);
      }
      return { inserted: rows.length, bytes };
    });
  }

  /** The tenant's counted bytes (reserved + live). Zero until the first upload or backfill. */
  async usedBytes(tenantId: string, manager?: EntityManager): Promise<number> {
    const runner = manager ?? this.dataSource;
    const rows: { bytes: string }[] = await runner.query(
      `SELECT "bytes" FROM "tenant_storage_usage" WHERE "tenant_id" = $1`,
      [tenantId],
    );
    return Number(rows[0]?.bytes ?? 0);
  }

  async usage(
    tenantId: string,
    manager?: EntityManager,
  ): Promise<{ bytes: number; objects: number }> {
    const runner = manager ?? this.dataSource;
    const rows: { bytes: string; objects: number }[] = await runner.query(
      `SELECT "bytes", "objects" FROM "tenant_storage_usage" WHERE "tenant_id" = $1`,
      [tenantId],
    );
    return {
      bytes: Number(rows[0]?.bytes ?? 0),
      objects: Number(rows[0]?.objects ?? 0),
    };
  }

  /** What the object rows add up to (the figure the running total must equal). */
  async sumRows(tenantId: string): Promise<{ bytes: number; objects: number }> {
    const rows: { bytes: string; objects: string }[] =
      await this.dataSource.query(
        `SELECT COALESCE(SUM("size_bytes"), 0) AS "bytes", COUNT(*) AS "objects"
           FROM "tenant_storage_objects"
          WHERE "tenant_id" = $1 AND "state" IN ('RESERVED', 'LIVE')`,
        [tenantId],
      );
    return {
      bytes: Number(rows[0].bytes),
      objects: Number(rows[0].objects),
    };
  }

  /** Set the running total to what the rows add up to. Operator-run repair; returns the drift fixed. */
  async repairUsage(
    tenantId: string,
  ): Promise<{ before: number; after: number }> {
    return this.dataSource.transaction(async (manager) => {
      const before = await this.lockUsage(manager, tenantId);
      const sum = this.rows<{ bytes: string; objects: string }>(
        await manager.query(
          `SELECT COALESCE(SUM("size_bytes"), 0) AS "bytes", COUNT(*) AS "objects"
             FROM "tenant_storage_objects"
            WHERE "tenant_id" = $1 AND "state" IN ('RESERVED', 'LIVE')`,
          [tenantId],
        ),
      )[0];
      await manager.query(
        `UPDATE "tenant_storage_usage"
            SET "bytes" = $2, "objects" = $3, "updated_at" = now()
          WHERE "tenant_id" = $1`,
        [tenantId, Number(sum.bytes), Number(sum.objects)],
      );
      return { before, after: Number(sum.bytes) };
    });
  }

  /** Correct one object's recorded size to the bucket's (reconciliation repair). */
  async correctSize(
    key: string,
    tenantId: string,
    actualSize: number,
  ): Promise<void> {
    await this.dataSource.transaction(async (manager) => {
      await this.lockUsage(manager, tenantId);
      const rows = this.rows<{ old: string }>(
        await manager.query(
          `UPDATE "tenant_storage_objects" o
              SET "size_bytes" = $3
             FROM (SELECT "size_bytes" AS old FROM "tenant_storage_objects"
                    WHERE "storage_key" = $1 AND "tenant_id" = $2
                      AND "state" IN ('RESERVED', 'LIVE') FOR UPDATE) prev
            WHERE o."storage_key" = $1 AND o."tenant_id" = $2
              AND o."state" IN ('RESERVED', 'LIVE')
          RETURNING prev.old`,
          [key, tenantId, actualSize],
        ),
      );
      if (rows[0]) {
        await this.addUsage(
          manager,
          tenantId,
          actualSize - Number(rows[0].old),
          0,
        );
      }
    });
  }

  /** RESERVED rows older than `olderThanMs` — reservations whose PUT outcome was never recorded. */
  async staleReservations(
    olderThanMs: number,
    limit = 500,
  ): Promise<{ key: string; tenantId: string; size: number }[]> {
    const rows: {
      storage_key: string;
      tenant_id: string;
      size_bytes: string;
    }[] = await this.dataSource.query(
      `SELECT "storage_key", "tenant_id", "size_bytes"
           FROM "tenant_storage_objects"
          WHERE "state" = 'RESERVED'
            AND "created_at" < now() - make_interval(secs => $1::double precision)
          ORDER BY "created_at"
          LIMIT $2`,
      [olderThanMs / 1000, limit],
    );
    return rows.map((r) => ({
      key: r.storage_key,
      tenantId: r.tenant_id,
      size: Number(r.size_bytes),
    }));
  }

  /** Which of `keys` the ledger already knows (any state, deleted tombstones included). */
  async knownKeys(keys: readonly string[]): Promise<Set<string>> {
    if (keys.length === 0) return new Set();
    const rows: { storage_key: string }[] = await this.dataSource.query(
      `SELECT "storage_key" FROM "tenant_storage_objects" WHERE "storage_key" = ANY($1::text[])`,
      [keys],
    );
    return new Set(rows.map((r) => r.storage_key));
  }

  /** Live/reserved keys of one tenant, keyset-paged (reconciliation against the bucket). */
  async countedKeys(
    tenantId: string,
    afterKey: string | null,
    limit: number,
  ): Promise<{ key: string; size: number }[]> {
    const rows: { storage_key: string; size_bytes: string }[] =
      await this.dataSource.query(
        `SELECT "storage_key", "size_bytes" FROM "tenant_storage_objects"
          WHERE "tenant_id" = $1 AND "state" IN ('RESERVED', 'LIVE')
            AND ($2::text IS NULL OR "storage_key" > $2)
          ORDER BY "storage_key" LIMIT $3`,
        [tenantId, afterKey, limit],
      );
    return rows.map((r) => ({
      key: r.storage_key,
      size: Number(r.size_bytes),
    }));
  }

  // ───────────────────────────────── helpers ───────────────────────────────── //

  /** Ensure the tenant's usage row exists and lock it; returns the current total. */
  private async lockUsage(
    manager: EntityManager,
    tenantId: string,
  ): Promise<number> {
    await manager.query(
      `INSERT INTO "tenant_storage_usage" ("tenant_id") VALUES ($1)
       ON CONFLICT ("tenant_id") DO NOTHING`,
      [tenantId],
    );
    const rows: { bytes: string }[] = await manager.query(
      `SELECT "bytes" FROM "tenant_storage_usage" WHERE "tenant_id" = $1 FOR UPDATE`,
      [tenantId],
    );
    return Number(rows[0].bytes);
  }

  private async addUsage(
    manager: EntityManager,
    tenantId: string,
    bytes: number,
    objects: number,
  ): Promise<void> {
    await manager.query(
      `UPDATE "tenant_storage_usage"
          SET "bytes" = GREATEST("bytes" + $2::bigint, 0),
              "objects" = GREATEST("objects" + $3::int, 0),
              "updated_at" = now()
        WHERE "tenant_id" = $1`,
      [tenantId, bytes, objects],
    );
  }

  /** `manager.query` of an UPDATE/DELETE … RETURNING is `[rows, affected]` on postgres. */
  private rows<T>(result: unknown): T[] {
    const r = result as unknown[];
    return (Array.isArray(r[0]) ? r[0] : r) as T[];
  }
}
