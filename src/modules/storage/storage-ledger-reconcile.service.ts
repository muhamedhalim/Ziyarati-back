import { Injectable, Logger } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';

import { StorageLedgerService } from './storage-ledger.service';
import { StorageService } from './storage.service';

const SAMPLE = 10;

export interface KeySample {
  count: number;
  bytes: number;
  sample: string[];
}

export interface TenantReconciliation {
  tenantId: string;
  /** What the bucket holds under the tenant's prefix (current objects). */
  s3Objects: number;
  s3Bytes: number;
  /** What the object rows add up to. */
  ledgerObjects: number;
  ledgerBytes: number;
  /** The running total the quota check reads. */
  aggregateBytes: number;
  aggregateObjects: number;
  /** In the bucket, not in the ledger (never backfilled, or uploaded outside the gateway). */
  missingInLedger: KeySample;
  /** In the ledger as counted, not in the bucket (deleted out of band). */
  missingInBucket: KeySample;
  /** In both, with different sizes. */
  sizeMismatch: { count: number; sample: string[] };
  /** aggregate − rows: non-zero means the running total itself is wrong. */
  aggregateDriftBytes: number;
  ok: boolean;
  repaired?: boolean;
}

export interface BackfillTenantResult {
  tenantId: string;
  scannedObjects: number;
  scannedBytes: number;
  /** Objects not yet in the ledger (inserted when `apply`). */
  newObjects: number;
  newBytes: number;
  /** Where to resume if the run is interrupted; undefined once the tenant is done. */
  resumeToken?: string;
}

/**
 * Verifies the storage ledger against the bucket and brings existing objects into it
 * (SUB-09). Operator tooling: driven by `src/storage-ledger.ts`, never by a request.
 * Reads the bucket (`s3:ListBucket`, `s3:GetObject` metadata) and writes only the ledger.
 */
@Injectable()
export class StorageLedgerReconcileService {
  private readonly logger = new Logger(StorageLedgerReconcileService.name);

  constructor(
    @InjectDataSource() private readonly dataSource: DataSource,
    private readonly ledger: StorageLedgerService,
    private readonly storage: StorageService,
  ) {}

  /** Tenant ids in stable order, resumable from `after`. */
  async tenantIds(after?: string, limit = 1000): Promise<string[]> {
    const rows: { id: string }[] = await this.dataSource.query(
      `SELECT "id" FROM "tenants"
        WHERE ($1::uuid IS NULL OR "id" > $1)
        ORDER BY "id" LIMIT $2`,
      [after ?? null, limit],
    );
    return rows.map((r) => r.id);
  }

  /**
   * Bucket prefixes that are not a known tenant: objects nobody can be billed for or
   * will ever delete. A report, never an action.
   */
  async unknownPrefixes(): Promise<string[]> {
    const prefixes = await this.storage.listTopLevelPrefixes();
    if (prefixes.length === 0) return [];
    const rows: { id: string }[] = await this.dataSource.query(
      `SELECT "id"::text AS "id" FROM "tenants" WHERE "id"::text = ANY($1::text[])`,
      [prefixes],
    );
    const known = new Set(rows.map((r) => r.id));
    return prefixes.filter((p) => !known.has(p));
  }

  /**
   * Resolve reservations whose PUT outcome was never recorded (a crash between
   * reserve and PUT, or between PUT and confirm): ask the bucket. Present → the
   * object is live at its real size; absent → give the bytes back.
   */
  async sweepReservations(
    olderThanMs = 10 * 60_000,
  ): Promise<{ promoted: number; released: number; resized: number }> {
    const out = { promoted: 0, released: 0, resized: 0 };
    for (;;) {
      const batch = await this.ledger.staleReservations(olderThanMs);
      if (batch.length === 0) return out;
      for (const r of batch) {
        const actual = await this.storage.headObjectSize(r.key);
        if (actual === null) {
          await this.ledger.release(r.key);
          out.released += 1;
          continue;
        }
        if (actual !== r.size) {
          await this.ledger.correctSize(r.key, r.tenantId, actual);
          out.resized += 1;
        }
        await this.ledger.confirm(r.key);
        out.promoted += 1;
      }
      // A batch that did not shrink would loop forever (e.g. every release failed silently).
      if (batch.length < 500) return out;
    }
  }

  /**
   * Compare one tenant's ledger with the bucket. With `repair`: bring in what is
   * missing from the ledger, drop what is no longer in the bucket, correct sizes,
   * and re-derive the running total.
   */
  async reconcileTenant(
    tenantId: string,
    repair = false,
  ): Promise<TenantReconciliation> {
    const bucket = new Map<string, number>();
    let token: string | undefined;
    do {
      const page = await this.storage.listTenantObjects(tenantId, token);
      for (const o of page.objects) bucket.set(o.key, o.size);
      token = page.next;
    } while (token);

    const missingInBucket: KeySample & { keys: string[] } = {
      count: 0,
      bytes: 0,
      sample: [],
      keys: [],
    };
    const sizeMismatch: {
      count: number;
      sample: string[];
      fix: Map<string, number>;
    } = {
      count: 0,
      sample: [],
      fix: new Map(),
    };
    const seen = new Set<string>();
    let after: string | null = null;
    for (;;) {
      const rows = await this.ledger.countedKeys(tenantId, after, 1000);
      if (rows.length === 0) break;
      for (const row of rows) {
        const actual = bucket.get(row.key);
        if (actual === undefined) {
          missingInBucket.count += 1;
          missingInBucket.bytes += row.size;
          missingInBucket.keys.push(row.key);
          if (missingInBucket.sample.length < SAMPLE)
            missingInBucket.sample.push(row.key);
          continue;
        }
        seen.add(row.key);
        if (actual !== row.size) {
          sizeMismatch.count += 1;
          sizeMismatch.fix.set(row.key, actual);
          if (sizeMismatch.sample.length < SAMPLE)
            sizeMismatch.sample.push(row.key);
        }
      }
      after = rows[rows.length - 1].key;
    }

    // Everything in the bucket the ledger holds NO row for (a tombstone counts as known).
    const candidates = [...bucket.keys()].filter((k) => !seen.has(k));
    const known = new Set<string>();
    for (let i = 0; i < candidates.length; i += 1000) {
      for (const k of await this.ledger.knownKeys(
        candidates.slice(i, i + 1000),
      ))
        known.add(k);
    }
    const missingInLedger: KeySample & {
      items: { key: string; size: number }[];
    } = {
      count: 0,
      bytes: 0,
      sample: [],
      items: [],
    };
    for (const key of candidates) {
      if (known.has(key)) continue;
      const size = bucket.get(key) as number;
      missingInLedger.count += 1;
      missingInLedger.bytes += size;
      missingInLedger.items.push({ key, size });
      if (missingInLedger.sample.length < SAMPLE)
        missingInLedger.sample.push(key);
    }

    let repaired = false;
    if (
      repair &&
      (missingInLedger.count > 0 ||
        missingInBucket.count > 0 ||
        sizeMismatch.count > 0)
    ) {
      for (let i = 0; i < missingInLedger.items.length; i += 1000) {
        await this.ledger.backfillBatch(
          tenantId,
          missingInLedger.items.slice(i, i + 1000),
        );
      }
      for (const key of missingInBucket.keys) {
        await this.ledger.recordDeleted(key, tenantId);
      }
      for (const [key, size] of sizeMismatch.fix) {
        await this.ledger.correctSize(key, tenantId, size);
      }
      repaired = true;
    }
    if (repair) {
      const sum = await this.ledger.sumRows(tenantId);
      const agg = await this.ledger.usage(tenantId);
      if (sum.bytes !== agg.bytes || sum.objects !== agg.objects) {
        await this.ledger.repairUsage(tenantId);
        repaired = true;
      }
    }

    const rowSum = await this.ledger.sumRows(tenantId);
    const agg = await this.ledger.usage(tenantId);
    let s3Bytes = 0;
    for (const size of bucket.values()) s3Bytes += size;
    const result: TenantReconciliation = {
      tenantId,
      s3Objects: bucket.size,
      s3Bytes,
      ledgerObjects: rowSum.objects,
      ledgerBytes: rowSum.bytes,
      aggregateBytes: agg.bytes,
      aggregateObjects: agg.objects,
      missingInLedger: {
        count: missingInLedger.count,
        bytes: missingInLedger.bytes,
        sample: missingInLedger.sample,
      },
      missingInBucket: {
        count: missingInBucket.count,
        bytes: missingInBucket.bytes,
        sample: missingInBucket.sample,
      },
      sizeMismatch: { count: sizeMismatch.count, sample: sizeMismatch.sample },
      aggregateDriftBytes: agg.bytes - rowSum.bytes,
      ok: false,
      repaired: repair ? repaired : undefined,
    };
    // After a repair the report describes the ledger as it now stands against the bucket.
    result.ok = repair
      ? result.aggregateDriftBytes === 0 &&
        result.ledgerBytes === result.s3Bytes &&
        result.ledgerObjects === result.s3Objects
      : missingInLedger.count === 0 &&
        missingInBucket.count === 0 &&
        sizeMismatch.count === 0 &&
        result.aggregateDriftBytes === 0;
    return result;
  }

  /**
   * Bring one tenant's existing objects into the ledger, page by page. Idempotent
   * (a known key is skipped) and resumable (`resumeToken` is the S3 continuation
   * token of the next page). `apply: false` counts what WOULD be added.
   */
  async backfillTenant(
    tenantId: string,
    options: {
      apply: boolean;
      resumeToken?: string;
      /** Called after every page with the token to resume from. */
      onPage?: (resumeToken: string | undefined) => void | Promise<void>;
    },
  ): Promise<BackfillTenantResult> {
    const result: BackfillTenantResult = {
      tenantId,
      scannedObjects: 0,
      scannedBytes: 0,
      newObjects: 0,
      newBytes: 0,
    };
    let token = options.resumeToken;
    do {
      const page = await this.storage.listTenantObjects(tenantId, token);
      result.scannedObjects += page.objects.length;
      for (const o of page.objects) result.scannedBytes += o.size;
      if (options.apply) {
        const r = await this.ledger.backfillBatch(tenantId, page.objects);
        result.newObjects += r.inserted;
        result.newBytes += r.bytes;
      } else {
        const known = await this.ledger.knownKeys(
          page.objects.map((o) => o.key),
        );
        for (const o of page.objects) {
          if (known.has(o.key)) continue;
          result.newObjects += 1;
          result.newBytes += o.size;
        }
      }
      token = page.next;
      result.resumeToken = token;
      await options.onPage?.(token);
    } while (token);
    return result;
  }
}
