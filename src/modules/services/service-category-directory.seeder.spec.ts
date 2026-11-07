import type { EntityManager } from 'typeorm';

import {
  categoryMatchKey,
  seedServiceCategoryDirectory,
  seedServiceCategoryDirectoryBestEffort,
} from './service-category-directory.seeder';

/**
 * In-memory stand-in for the three statements the seeder issues (advisory lock,
 * SELECT existing, INSERT … unnest, UPDATE restore). It applies the INSERTs to a
 * row list so a second run sees what the first one wrote — the point of the
 * idempotency tests.
 */
interface Row {
  id: string;
  name: string;
  parentId: string | null;
  deleted_at: Date | null;
}
function fakeManager(initial: Row[] = []) {
  const rows: Row[] = [...initial];
  let n = 0;
  const query = jest.fn(async (sql: string, params: unknown[] = []) => {
    if (sql.includes('pg_advisory_xact_lock')) return [];
    if (sql.startsWith('SELECT id, name, "parentId"'))
      return rows.map((r) => ({ ...r }));
    if (sql.includes('INSERT INTO service_categories')) {
      if (sql.includes('"parentId"')) {
        const [, parents, names] = params as [string, string[], string[]];
        names.forEach((name, i) =>
          rows.push({
            id: `sub-${++n}`,
            name,
            parentId: parents[i],
            deleted_at: null,
          }),
        );
        return [];
      }
      const [, names] = params as [string, string[]];
      return names.map((name) => {
        const row = {
          id: `main-${++n}`,
          name,
          parentId: null,
          deleted_at: null,
        };
        rows.push(row);
        return { id: row.id, name };
      });
    }
    if (sql.startsWith('UPDATE service_categories SET deleted_at = NULL')) {
      const [ids] = params as [string[]];
      rows.forEach((r) => {
        if (ids.includes(r.id)) r.deleted_at = null;
      });
      return [];
    }
    throw new Error(`unexpected SQL: ${sql}`);
  });
  return { manager: { query } as unknown as EntityManager, rows, query };
}

const live = (r: Row[]) => r.filter((x) => !x.deleted_at);

describe('seedServiceCategoryDirectory', () => {
  it('creates 20 main + 230 sub categories for an empty clinic, each sub under its own main', async () => {
    const { manager, rows } = fakeManager();
    const r = await seedServiceCategoryDirectory(manager, 't1');
    expect(r).toMatchObject({
      mainsCreated: 20,
      subsCreated: 230,
      restored: 0,
    });
    expect(rows.filter((x) => !x.parentId)).toHaveLength(20);
    expect(rows.filter((x) => x.parentId)).toHaveLength(230);
    // every sub points at a main that exists
    const mainIds = new Set(rows.filter((x) => !x.parentId).map((x) => x.id));
    expect(
      rows.filter((x) => x.parentId).every((x) => mainIds.has(x.parentId!)),
    ).toBe(true);
  });

  it('is idempotent: a second and third run create nothing', async () => {
    const { manager, rows } = fakeManager();
    await seedServiceCategoryDirectory(manager, 't1');
    const again = await seedServiceCategoryDirectory(manager, 't1');
    const third = await seedServiceCategoryDirectory(manager, 't1');
    expect(again).toMatchObject({
      mainsCreated: 0,
      subsCreated: 0,
      mainsExisting: 20,
      subsExisting: 230,
    });
    expect(third).toMatchObject({ mainsCreated: 0, subsCreated: 0 });
    expect(rows).toHaveLength(250);
  });

  it('keeps the same sub name under two different mains as two rows', async () => {
    const { manager, rows } = fakeManager();
    await seedServiceCategoryDirectory(manager, 't1');
    expect(
      rows.filter((x) => x.name === 'قلب الأطفال' && x.parentId),
    ).toHaveLength(2);
    expect(rows.filter((x) => x.name === 'النساء والولادة')).toHaveLength(2); // main + sub
  });

  it('reuses an existing main by name (case/space-insensitive) and does not touch it', async () => {
    const existing: Row = {
      id: 'mine',
      name: '  طب  الأسنان ',
      parentId: null,
      deleted_at: null,
    };
    const { manager, rows } = fakeManager([existing]);
    const r = await seedServiceCategoryDirectory(manager, 't1');
    expect(r.mainsCreated).toBe(19);
    expect(r.mainsExisting).toBe(1);
    expect(rows.find((x) => x.id === 'mine')).toEqual(existing);
    // its 13 subs were attached to the EXISTING row, not to a duplicate
    expect(rows.filter((x) => x.parentId === 'mine')).toHaveLength(13);
    expect(
      live(rows).filter(
        (x) => categoryMatchKey(x.name) === 'طب الأسنان' && !x.parentId,
      ),
    ).toHaveLength(1);
  });

  it('does not merge an existing top-level category with a same-named SUB (different level)', async () => {
    const flat: Row = {
      id: 'flat',
      name: 'العلاج الطبيعي',
      parentId: null,
      deleted_at: null,
    };
    const { manager, rows } = fakeManager([flat]);
    const r = await seedServiceCategoryDirectory(manager, 't1');
    expect(r.subsCreated).toBe(230);
    expect(rows.filter((x) => x.name === 'العلاج الطبيعي')).toHaveLength(2);
    expect(rows.find((x) => x.id === 'flat')!.parentId).toBeNull();
  });

  it('leaves a soft-deleted main (and its whole subtree) alone by default', async () => {
    const del: Row = {
      id: 'gone',
      name: 'الجراحة',
      parentId: null,
      deleted_at: new Date(),
    };
    const { manager, rows } = fakeManager([del]);
    const r = await seedServiceCategoryDirectory(manager, 't1');
    expect(r).toMatchObject({
      mainsCreated: 19,
      subsCreated: 217,
      skippedDeleted: 1,
    });
    expect(rows.filter((x) => x.parentId === 'gone')).toHaveLength(0);
    expect(rows.find((x) => x.id === 'gone')!.deleted_at).not.toBeNull();
  });

  it('with restoreDeleted, un-deletes it instead of duplicating it', async () => {
    const del: Row = {
      id: 'gone',
      name: 'الجراحة',
      parentId: null,
      deleted_at: new Date(),
    };
    const { manager, rows } = fakeManager([del]);
    const r = await seedServiceCategoryDirectory(manager, 't1', {
      restoreDeleted: true,
    });
    expect(r).toMatchObject({
      mainsCreated: 19,
      subsCreated: 230 - 0,
      restored: 1,
    });
    expect(rows.find((x) => x.id === 'gone')!.deleted_at).toBeNull();
    expect(
      rows.filter((x) => x.name === 'الجراحة' && !x.parentId),
    ).toHaveLength(1);
    expect(rows.filter((x) => x.parentId === 'gone')).toHaveLength(13);
  });

  it('takes a per-clinic advisory lock before reading', async () => {
    const { manager, query } = fakeManager();
    await seedServiceCategoryDirectory(manager, 'tenant-xyz');
    expect(query.mock.calls[0][0]).toContain('pg_advisory_xact_lock');
    expect(query.mock.calls[0][1]).toEqual([
      'service-category-directory:tenant-xyz',
    ]);
  });

  it('sets the PDF order as sort_order (mains 1..20, subs 1..n)', async () => {
    const { manager, query } = fakeManager();
    await seedServiceCategoryDirectory(manager, 't1');
    const mainInsert = query.mock.calls.find(
      (c) =>
        String(c[0]).includes('INSERT') && !String(c[0]).includes('"parentId"'),
    )!;
    expect((mainInsert[1] as unknown[])[2]).toEqual(
      Array.from({ length: 20 }, (_, i) => i + 1),
    );
    const subInsert = query.mock.calls.find(
      (c) =>
        String(c[0]).includes('"parentId"') && String(c[0]).includes('INSERT'),
    )!;
    expect((subInsert[1] as number[][])[3].slice(0, 9)).toEqual([
      1, 2, 3, 4, 5, 6, 7, 8, 9,
    ]);
  });
});

describe('seedServiceCategoryDirectoryBestEffort', () => {
  it('swallows a failure (sign-up must never fail because of it) and logs it', async () => {
    const warn = jest.fn();
    const manager = {
      transaction: jest.fn().mockRejectedValue(new Error('boom')),
    } as unknown as EntityManager;
    await expect(
      seedServiceCategoryDirectoryBestEffort(manager, 't1', { warn }),
    ).resolves.toBeNull();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('boom'));
  });
});

describe('seedServiceCategoryDirectory — selection state of new rows', () => {
  const insertFlags = (query: jest.Mock) =>
    query.mock.calls
      .filter((c) => String(c[0]).includes('INSERT INTO service_categories'))
      .map((c) => (c[1] as unknown[])[(c[1] as unknown[]).length - 1]);

  it('inserts main and sub rows UNSELECTED (is_active=false) by default', async () => {
    const { manager, query } = fakeManager();
    await seedServiceCategoryDirectory(manager, 't1');
    expect(insertFlags(query)).toEqual([false, false]);
    const sql = query.mock.calls
      .map((c) => String(c[0]))
      .filter((s) => s.includes('INSERT INTO service_categories'));
    // no hard-coded "true": the flag is always the bound parameter
    expect(sql.every((s) => !/,\s*true\s*,/.test(s))).toBe(true);
  });

  it('can import as selected when asked', async () => {
    const { manager, query } = fakeManager();
    await seedServiceCategoryDirectory(manager, 't1', { selected: true });
    expect(insertFlags(query)).toEqual([true, true]);
  });
});
