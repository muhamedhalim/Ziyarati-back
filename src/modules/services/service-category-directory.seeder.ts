import { DataSource, EntityManager } from 'typeorm';

import {
  SERVICE_CATEGORY_DIRECTORY,
  type ServiceCategoryDirectoryGroup,
} from './data/service-category-directory';

/**
 * Imports the clinic specialty directory (main categories + subcategories,
 * see `data/service-category-directory.ts`) into ONE clinic's
 * `service_categories`.
 *
 * IDEMPOTENT. Running it again — or on a clinic that already has some of these
 * names — never creates a second copy and never edits an existing row:
 *  - a main category matches an existing TOP-LEVEL row of the clinic by name;
 *  - a subcategory matches an existing row UNDER THAT main by name;
 *  - matching ignores case and runs of whitespace, nothing else (the PDF
 *    wording is the source of truth, so no stemming/diacritic folding);
 *  - matched rows are left exactly as they are (active flag, description,
 *    order, services attached all untouched);
 *  - only genuinely missing rows are inserted, so the result of N runs equals
 *    the result of one;
 *  - inserted rows start UNSELECTED (`is_active = false`) — see
 *    {@link DirectorySeedOptions.selected}. "Selected" is the clinic's choice.
 *
 * A row the clinic SOFT-DELETED is treated as a deliberate choice: it is
 * skipped (and, for a main category, so is its whole subtree) unless
 * `restoreDeleted` is set, in which case it is un-deleted rather than duplicated.
 *
 * ATOMIC + SAFE. Everything for one clinic runs on the caller's transaction
 * (see {@link seedServiceCategoryDirectoryForTenant}) under a per-clinic
 * transaction-scoped advisory lock, so two concurrent runs (a second import
 * process, or sign-up racing a backfill) serialise instead of both inserting.
 */
export interface DirectorySeedOptions {
  /** Un-delete matching soft-deleted rows instead of leaving them alone. */
  restoreDeleted?: boolean;
  /** Override the dataset (tests). Defaults to the PDF directory. */
  groups?: readonly ServiceCategoryDirectoryGroup[];
  /**
   * Whether NEWLY inserted rows start out SELECTED (`is_active = true`).
   * Default false: the directory is a menu the clinic owner picks from on
   * /app/services → Categories, so a freshly imported row is "not selected yet"
   * and is therefore not offered in the service form nor shown on the
   * Marketplace. Existing rows are never touched either way.
   */
  selected?: boolean;
}

export interface DirectorySeedResult {
  tenantId: string;
  mainsCreated: number;
  subsCreated: number;
  mainsExisting: number;
  subsExisting: number;
  /** Soft-deleted rows brought back (only with `restoreDeleted`). */
  restored: number;
  /** Soft-deleted rows left deleted (default), main + sub counted separately. */
  skippedDeleted: number;
}

interface ExistingRow {
  id: string;
  name: string;
  parentId: string | null;
  deleted_at: Date | null;
}

/** Match key: case-insensitive, whitespace-collapsed, NFC. Nothing more. */
export function categoryMatchKey(name: string): string {
  return String(name ?? '')
    .normalize('NFC')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

const keyOf = (parentId: string | null, name: string): string =>
  `${parentId ?? ''}|${categoryMatchKey(name)}`;

/**
 * Seeds one clinic on the given manager. The manager MUST be inside a
 * transaction (the advisory lock is transaction-scoped).
 */
export async function seedServiceCategoryDirectory(
  manager: EntityManager,
  tenantId: string,
  options: DirectorySeedOptions = {},
): Promise<DirectorySeedResult> {
  const groups = options.groups ?? SERVICE_CATEGORY_DIRECTORY;
  const restoreDeleted = options.restoreDeleted === true;
  const selected = options.selected === true;

  await manager.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, [
    `service-category-directory:${tenantId}`,
  ]);

  const rows = (await manager.query(
    `SELECT id, name, "parentId", deleted_at
       FROM service_categories
      WHERE "tenantId" = $1`,
    [tenantId],
  )) as ExistingRow[];

  // Live rows win over soft-deleted ones with the same key.
  const byKey = new Map<string, ExistingRow>();
  for (const r of rows) {
    const k = keyOf(r.parentId, r.name);
    const prev = byKey.get(k);
    if (!prev || (prev.deleted_at && !r.deleted_at)) byKey.set(k, r);
  }

  const result: DirectorySeedResult = {
    tenantId,
    mainsCreated: 0,
    subsCreated: 0,
    mainsExisting: 0,
    subsExisting: 0,
    restored: 0,
    skippedDeleted: 0,
  };
  const toRestore: string[] = [];

  /** Resolves a row to "use this id", "create it", or "leave it deleted". */
  const resolve = (
    parentId: string | null,
    name: string,
  ): { id: string } | 'create' | 'skip' => {
    const hit = byKey.get(keyOf(parentId, name));
    if (!hit) return 'create';
    if (!hit.deleted_at) return { id: hit.id };
    if (restoreDeleted) {
      toRestore.push(hit.id);
      return { id: hit.id };
    }
    return 'skip';
  };

  // ── Main categories ────────────────────────────────────────────────────── //
  const mainIds: (string | null)[] = [];
  const mainsToInsert: { index: number; name: string; sort: number }[] = [];
  const skippedMain = new Set<number>();
  groups.forEach((g, i) => {
    const r = resolve(null, g.name);
    if (r === 'create') {
      mainIds.push(null);
      mainsToInsert.push({ index: i, name: g.name, sort: i + 1 });
    } else if (r === 'skip') {
      mainIds.push(null);
      skippedMain.add(i);
      result.skippedDeleted += 1;
    } else {
      mainIds.push(r.id);
      result.mainsExisting += 1;
    }
  });
  if (mainsToInsert.length > 0) {
    const inserted = (await manager.query(
      `INSERT INTO service_categories ("tenantId", name, is_active, sort_order)
       SELECT $1::uuid, v.name, $4::boolean, v.sort_order
         FROM unnest($2::text[], $3::int[]) AS v(name, sort_order)
       RETURNING id, name`,
      [
        tenantId,
        mainsToInsert.map((m) => m.name),
        mainsToInsert.map((m) => m.sort),
        selected,
      ],
    )) as { id: string; name: string }[];
    const idByName = new Map(inserted.map((r) => [r.name, r.id]));
    for (const m of mainsToInsert) {
      mainIds[m.index] = idByName.get(m.name) ?? null;
    }
    result.mainsCreated = mainsToInsert.length;
  }

  // ── Subcategories ──────────────────────────────────────────────────────── //
  const subParents: string[] = [];
  const subNames: string[] = [];
  const subSorts: number[] = [];
  groups.forEach((g, i) => {
    const parentId = mainIds[i];
    if (!parentId || skippedMain.has(i)) return; // parent left deleted: leave subtree alone
    g.children.forEach((child, j) => {
      const r = resolve(parentId, child);
      if (r === 'create') {
        subParents.push(parentId);
        subNames.push(child);
        subSorts.push(j + 1);
      } else if (r === 'skip') {
        result.skippedDeleted += 1;
      } else {
        result.subsExisting += 1;
      }
    });
  });

  if (subNames.length > 0) {
    await manager.query(
      `INSERT INTO service_categories ("tenantId", "parentId", name, is_active, sort_order)
       SELECT $1::uuid, v.parent_id, v.name, $5::boolean, v.sort_order
         FROM unnest($2::uuid[], $3::text[], $4::int[]) AS v(parent_id, name, sort_order)`,
      [tenantId, subParents, subNames, subSorts, selected],
    );
    result.subsCreated = subNames.length;
  }

  if (toRestore.length > 0) {
    await manager.query(
      `UPDATE service_categories SET deleted_at = NULL WHERE id = ANY($1::uuid[]) AND "tenantId" = $2`,
      [toRestore, tenantId],
    );
    result.restored = toRestore.length;
  }

  return result;
}

/** One clinic, in its own transaction. */
export function seedServiceCategoryDirectoryForTenant(
  dataSource: DataSource,
  tenantId: string,
  options: DirectorySeedOptions = {},
): Promise<DirectorySeedResult> {
  return dataSource.transaction((manager) =>
    seedServiceCategoryDirectory(manager, tenantId, options),
  );
}

export interface DirectorySeedAllOptions extends DirectorySeedOptions {
  /** Restrict to one clinic. */
  tenantId?: string;
  /** Run the real code path, then roll back: reports what WOULD change. */
  dryRun?: boolean;
  onProgress?: (r: DirectorySeedResult & { slug: string }) => void;
}

class DryRunRollback extends Error {
  constructor(readonly result: DirectorySeedResult) {
    super('dry-run rollback');
  }
}

/**
 * Every non-deleted clinic (or one), each in its OWN transaction so one clinic
 * failing never leaves another half-seeded. Re-runnable.
 */
export async function seedServiceCategoryDirectoryForAllTenants(
  dataSource: DataSource,
  options: DirectorySeedAllOptions = {},
): Promise<DirectorySeedResult[]> {
  const tenants = (await dataSource.query(
    `SELECT id, slug FROM tenants
      WHERE deleted_at IS NULL ${options.tenantId ? 'AND id = $1' : ''}
      ORDER BY created_at ASC`,
    options.tenantId ? [options.tenantId] : [],
  )) as { id: string; slug: string }[];

  const out: DirectorySeedResult[] = [];
  for (const t of tenants) {
    let result: DirectorySeedResult;
    if (options.dryRun) {
      try {
        await dataSource.transaction(async (manager) => {
          throw new DryRunRollback(
            await seedServiceCategoryDirectory(manager, t.id, options),
          );
        });
        continue; // unreachable: the callback always throws
      } catch (e) {
        if (!(e instanceof DryRunRollback)) throw e;
        result = e.result;
      }
    } else {
      result = await seedServiceCategoryDirectoryForTenant(
        dataSource,
        t.id,
        options,
      );
    }
    out.push(result);
    options.onProgress?.({ ...result, slug: t.slug });
  }
  return out;
}

/**
 * New-clinic hook: seeds on the sign-up / provisioning transaction, but inside
 * a SAVEPOINT and swallowing failure — a clinic must never fail to be created
 * because its starter category list could not be written. A failure is logged;
 * the clinic is then simply seeded by the next run of the import script.
 */
export async function seedServiceCategoryDirectoryBestEffort(
  manager: EntityManager,
  tenantId: string,
  log: { warn: (message: string) => void } = console,
): Promise<DirectorySeedResult | null> {
  try {
    return await manager.transaction((nested) =>
      seedServiceCategoryDirectory(nested, tenantId),
    );
  } catch (e) {
    log.warn(
      `service-category directory seed skipped for tenant ${tenantId}: ${
        e instanceof Error ? e.message : String(e)
      }`,
    );
    return null;
  }
}
