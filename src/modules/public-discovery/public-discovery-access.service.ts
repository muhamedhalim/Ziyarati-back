import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';

import { AccessCacheService } from '../subscription-billing/access-cache.service';
import { AccessControlService } from '../subscription-billing/access-control.service';
import { BillingModeService } from '../subscription-billing/billing-mode.service';

/**
 * How stale the eligibility table may get before a public request re-derives it. A time-driven
 * change (a trial or grace window ending) has no event, so this bounds how long a clinic that just
 * locked can still be listed; direct lookups re-check the real decision and never wait on it.
 */
export const DISCOVERY_ACCESS_TTL_MS = 30_000;

const ADVISORY_LOCK = 'public_discovery_locked.refresh';
const PARALLEL = 20;

/**
 * Keeps `public_discovery_locked` (clinics that currently have NO operational platform access) equal
 * to the REAL access decision (subscription audit 2026-11-11, SUB-18).
 *
 * The decision is never re-implemented here: each candidate clinic is asked of
 * `AccessControlService.resolve(id, null)` - the same tenant-wide question the request guards ask - and
 * the clinics refused are written down so the anonymous discovery / booking SQL can exclude them (see
 * the migration for why a table, and why a deny list). FREE billing mode short-circuits to "nobody is
 * locked", exactly what the decision itself answers in that mode.
 *
 * Refresh paths: lazily on public traffic (`touch`, never blocks a request), whenever an access
 * decision is invalidated (this replica or another), and explicitly (`refresh`) by the paid
 * activation and by tests. One refresh runs at a time per process, and across replicas through an
 * advisory lock (a replica that loses the lock simply uses the winner's result).
 */
@Injectable()
export class PublicDiscoveryAccessService implements OnModuleInit {
  private readonly logger = new Logger(PublicDiscoveryAccessService.name);
  private lastRefreshAt = 0;
  private lastFailureAt = 0;
  private inFlight: Promise<void> | null = null;
  private pendingAll = false;
  private readonly pendingTenants = new Set<string>();

  constructor(
    @InjectDataSource() private readonly dataSource: DataSource,
    private readonly access: AccessControlService,
    private readonly mode: BillingModeService,
    private readonly cache: AccessCacheService,
  ) {}

  onModuleInit(): void {
    // A decision changed (grant, suspension, subscription event, billing mode...): re-derive.
    this.cache.onInvalidate((tenantId) => {
      if (tenantId === '*') this.pendingAll = true;
      else this.pendingTenants.add(tenantId);
      void this.flush();
    });
  }

  /**
   * Called on public traffic: starts a refresh in the background when the table is older than the
   * TTL. Never awaited by the caller, never throws.
   */
  touch(): void {
    const now = Date.now();
    if (now - this.lastRefreshAt < DISCOVERY_ACCESS_TTL_MS) return;
    if (now - this.lastFailureAt < 5_000) return; // back off after a failed round
    this.pendingAll = true;
    void this.flush();
  }

  /** The real decision for one clinic: use before serving a clinic's own page or taking a booking. */
  async hasAccess(tenantId: string): Promise<boolean> {
    try {
      return (await this.access.resolve(tenantId, null)).allowed;
    } catch (err) {
      // Failing closed: a clinic we cannot decide about is not offered.
      this.logger.warn(
        `access decision failed for ${tenantId}: ${(err as Error)?.message}`,
      );
      return false;
    }
  }

  /**
   * Re-derive the table now. `tenantIds` limits the work to those clinics; omitted = everyone.
   * Resolves when the table reflects the decisions (or another replica's refresh holds the lock).
   */
  async refresh(tenantIds?: readonly string[]): Promise<void> {
    if (tenantIds) for (const id of tenantIds) this.pendingTenants.add(id);
    else this.pendingAll = true;
    await this.flush();
  }

  // ───────────────────────────────── internals ───────────────────────────────── //

  /**
   * Runs refresh rounds until nothing is pending. Requests that arrive while a round runs are folded
   * into the next one. A round that fails stops the loop (its work stays pending for the next `touch`
   * or invalidation), so a persistent fault cannot spin.
   */
  private async flush(): Promise<void> {
    for (;;) {
      // Wait out any round in flight, including one ANOTHER caller started to cover the work this
      // caller queued: returning as soon as nothing is pending would resolve `refresh()` while that
      // round was still writing, so the caller could read the table from before its own request.
      if (this.inFlight) {
        await this.inFlight;
        continue;
      }
      if (!this.pendingAll && this.pendingTenants.size === 0) return;
      const round = this.run().finally(() => {
        this.inFlight = null;
      });
      this.inFlight = round.then(() => undefined);
      if (!(await round)) return;
    }
  }

  /** One round. Returns false (after logging) when it failed; never throws. */
  private async run(): Promise<boolean> {
    const all = this.pendingAll;
    const only = all ? null : [...this.pendingTenants];
    this.pendingAll = false;
    this.pendingTenants.clear();
    try {
      await this.derive(only);
      if (all) this.lastRefreshAt = Date.now();
      return true;
    } catch (err) {
      this.logger.error(
        `public discovery access refresh failed: ${(err as Error)?.message}`,
      );
      this.lastFailureAt = Date.now();
      if (all) this.pendingAll = true;
      else for (const id of only ?? []) this.pendingTenants.add(id);
      return false;
    }
  }

  private async derive(only: string[] | null): Promise<void> {
    // A session-level advisory lock must be taken and released on the SAME connection, so this
    // holds one for the duration. Single writer across replicas; the others keep serving the table.
    const runner = this.dataSource.createQueryRunner();
    await runner.connect();
    try {
      const lock: { got: boolean }[] = await runner.query(
        `SELECT pg_try_advisory_lock(hashtext($1)) AS got`,
        [ADVISORY_LOCK],
      );
      if (!lock[0]?.got) return;
      try {
        await this.write(only);
      } finally {
        await runner.query(`SELECT pg_advisory_unlock(hashtext($1))`, [
          ADVISORY_LOCK,
        ]);
      }
    } finally {
      await runner.release();
    }
  }

  private async write(only: string[] | null): Promise<void> {
    const candidates: { id: string }[] = await this.dataSource.query(
      `SELECT "id" FROM "tenants"
        WHERE "approval_status"::text = 'APPROVED' AND "is_active" = true AND "deleted_at" IS NULL
          AND ($1::uuid[] IS NULL OR "id" = ANY($1::uuid[]))`,
      [only],
    );
    let locked: string[];
    if (!(await this.mode.isPaidMode())) {
      locked = []; // FREE mode: nothing is gated, nobody is locked
    } else {
      locked = [];
      for (let i = 0; i < candidates.length; i += PARALLEL) {
        const slice = candidates.slice(i, i + PARALLEL);
        const answers = await Promise.all(
          slice.map(async (c) => ((await this.hasAccess(c.id)) ? null : c.id)),
        );
        for (const id of answers) if (id) locked.push(id);
      }
    }
    await this.dataSource.transaction(async (m) => {
      // Clear the ones now open (and any row for a clinic that is no longer a candidate at all),
      // then record the ones now locked. Scoped: a partial refresh never touches other clinics.
      await m.query(
        `DELETE FROM "public_discovery_locked"
          WHERE ($1::uuid[] IS NULL OR "tenant_id" = ANY($1::uuid[]))
            AND "tenant_id" <> ALL($2::uuid[])`,
        [only, locked],
      );
      if (locked.length > 0) {
        await m.query(
          `INSERT INTO "public_discovery_locked" ("tenant_id", "computed_at")
           SELECT t, now() FROM unnest($1::uuid[]) AS t
           ON CONFLICT ("tenant_id") DO UPDATE SET "computed_at" = now()`,
          [locked],
        );
      }
    });
  }
}
