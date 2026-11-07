import { AppError, ErrorCode } from '../../common/errors';
import { ServiceCategoryService } from './service-category.service';

/**
 * Two-level hierarchy rules of the category service, with the repositories
 * mocked (the same style as the sibling services specs). The SQL itself —
 * tree listing, ordering, the unique-per-parent behaviour — is exercised
 * against a real Postgres by the import/API verification, not here.
 */
const TENANT = 'tenant-1';

type Row = Record<string, unknown> & { id: string };
function build(rows: Row[], owned = 0) {
  const matches = (r: Row, where: Record<string, unknown>) =>
    Object.entries(where).every(([k, v]) => {
      if (k === 'tenant') return true;
      // TypeORM's IsNull() find operator
      if (
        v &&
        typeof v === 'object' &&
        (v as { _type?: string })._type === 'isNull'
      ) {
        return r[k] === null || r[k] === undefined;
      }
      return r[k] === v;
    });

  const categories = {
    findOne: jest.fn(
      async ({ where }: { where: Record<string, unknown> }) =>
        rows.find((r) => matches(r, where)) ?? null,
    ),
    count: jest.fn(
      async ({ where }: { where: Record<string, unknown> }) =>
        rows.filter((r) => matches(r, where)).length,
    ),
    create: jest.fn((v: Row) => v),
    save: jest.fn(async (v: Row) => v),
    softDelete: jest.fn(async () => undefined),
    update: jest.fn(async () => undefined),
    createQueryBuilder: jest.fn(() => {
      const qb: Record<string, unknown> = {};
      for (const m of ['select', 'where', 'andWhere']) qb[m] = () => qb;
      qb.getRawOne = async () => ({ max: 4 });
      return qb;
    }),
  };
  const services = { count: jest.fn(async () => owned) };
  const service = new ServiceCategoryService(
    categories as never,
    services as never,
  );
  return { service, categories, services };
}

const main = (id: string, extra: Partial<Row> = {}): Row => ({
  id,
  name: id,
  parent_id: null,
  ...extra,
});
const sub = (id: string, parent: string): Row => ({
  id,
  name: id,
  parent_id: parent,
});

async function code(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (e) {
    return (e as AppError).code ?? (e as AppError).message;
  }
  return 'NO_ERROR';
}

describe('ServiceCategoryService — hierarchy', () => {
  it('creates a subcategory under a main category of the clinic, appended at the end', async () => {
    const { service, categories } = build([main('m1')]);
    await service.create(TENANT, { name: 'Sub', parentId: 'm1' });
    expect(categories.save).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'Sub', parent_id: 'm1', sort_order: 5 }),
    );
  });

  it('selects an unselected main when an active subcategory is created under it', async () => {
    const { service, categories } = build([main('m1', { is_active: false })]);
    await service.create(TENANT, { name: 'S', parentId: 'm1' } as never);
    expect(categories.update).toHaveBeenCalledWith(
      { id: 'm1' },
      { is_active: true },
    );
  });

  it('does not touch an already selected main', async () => {
    const { service, categories } = build([main('m1', { is_active: true })]);
    await service.create(TENANT, { name: 'S', parentId: 'm1' } as never);
    expect(categories.update).not.toHaveBeenCalled();
  });

  it('creates a main category when no parent is given (existing behaviour)', async () => {
    const { service, categories } = build([]);
    await service.create(TENANT, { name: 'Dental' });
    expect(categories.save).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'Dental', parent_id: null }),
    );
  });

  it('refuses a parent that is not in this clinic (404)', async () => {
    const { service } = build([]);
    await expect(
      service.create(TENANT, { name: 'S', parentId: 'ghost' }),
    ).rejects.toMatchObject({
      code: ErrorCode.NOT_FOUND,
    });
  });

  it('refuses a SUBcategory as parent — two levels max (400)', async () => {
    const { service } = build([main('m1'), sub('s1', 'm1')]);
    expect(
      await code(service.create(TENANT, { name: 'S', parentId: 's1' })),
    ).toBe(ErrorCode.BAD_REQUEST);
  });

  it('refuses a name already used by a sibling (409) but allows it under another parent', async () => {
    const rows = [
      main('m1'),
      main('m2'),
      { id: 's1', name: 'Pediatric Cardiology', parent_id: 'm1' },
    ];
    const { service } = build(rows);
    expect(
      await code(
        service.create(TENANT, {
          name: 'Pediatric Cardiology',
          parentId: 'm1',
        }),
      ),
    ).toBe(ErrorCode.CONFLICT);
    expect(
      await code(
        service.create(TENANT, {
          name: 'Pediatric Cardiology',
          parentId: 'm2',
        }),
      ),
    ).toBe('NO_ERROR');
  });

  it('does not let a main that has subcategories become a subcategory (409)', async () => {
    const { service } = build([main('m1'), main('m2'), sub('s1', 'm1')]);
    expect(await code(service.update(TENANT, 'm1', { parentId: 'm2' }))).toBe(
      ErrorCode.CONFLICT,
    );
  });

  it('does not let a category be its own parent (400)', async () => {
    const { service } = build([main('m1')]);
    expect(await code(service.update(TENANT, 'm1', { parentId: 'm1' }))).toBe(
      ErrorCode.BAD_REQUEST,
    );
  });

  it('promotes a subcategory to a main category with parentId null', async () => {
    const { service, categories } = build([main('m1'), sub('s1', 'm1')]);
    await service.update(TENANT, 's1', { parentId: null });
    expect(categories.save).toHaveBeenCalledWith(
      expect.objectContaining({ id: 's1', parent_id: null }),
    );
  });

  it('leaves the parent alone when parentId is not sent (plain rename keeps the hierarchy)', async () => {
    const { service, categories } = build([main('m1'), sub('s1', 'm1')]);
    await service.update(TENANT, 's1', { description: 'x' });
    expect(categories.save).toHaveBeenCalledWith(
      expect.objectContaining({ id: 's1', parent_id: 'm1', description: 'x' }),
    );
  });

  it('refuses to delete a category that still has subcategories (409)', async () => {
    const { service, categories } = build([main('m1'), sub('s1', 'm1')]);
    expect(await code(service.remove(TENANT, 'm1'))).toBe(ErrorCode.CONFLICT);
    expect(categories.softDelete).not.toHaveBeenCalled();
  });

  it('refuses to delete a subcategory that still owns services (409)', async () => {
    const { service, categories } = build([main('m1'), sub('s1', 'm1')], 2);
    expect(await code(service.remove(TENANT, 's1'))).toBe(ErrorCode.CONFLICT);
    expect(categories.softDelete).not.toHaveBeenCalled();
  });

  it('soft-deletes a leaf with no services', async () => {
    const { service, categories } = build([main('m1'), sub('s1', 'm1')]);
    await expect(service.remove(TENANT, 's1')).resolves.toEqual({
      id: 's1',
      deleted: true,
    });
    expect(categories.softDelete).toHaveBeenCalledWith('s1');
  });
});

/**
 * Selection (the clinic's pick from the specialty directory, stored as
 * `is_active`). A fake transaction manager stands in for Postgres; the real
 * SQL path is covered by the API verification against a migrated database.
 */
describe('ServiceCategoryService — selection', () => {
  type SelRow = Row & { is_active: boolean; tenantId: string };
  function buildSel(
    rows: SelRow[],
    ownedByCategory: Record<string, number> = {},
  ) {
    const inList = (v: unknown): string[] | null =>
      v && typeof v === 'object' && (v as { _type?: string })._type === 'in'
        ? ((v as { _value: string[] })._value ?? null)
        : null;
    const written: { ids: string[]; selected: boolean }[] = [];
    const repo = {
      find: jest.fn(async ({ where }: { where: Record<string, unknown> }) => {
        const tenant = (where.tenant as { id: string }).id;
        return rows.filter((r) => {
          if (r.tenantId !== tenant) return false;
          const ids = inList(where.id);
          if (ids && !ids.includes(r.id)) return false;
          const parents = inList(where.parent_id);
          if (parents && !parents.includes(r.parent_id as string)) return false;
          return true;
        });
      }),
      createQueryBuilder: jest.fn(() => {
        let selected = true;
        let ids: string[] = [];
        const qb: Record<string, unknown> = {};
        qb.update = () => qb;
        qb.set = (v: { is_active: boolean }) => {
          selected = v.is_active;
          return qb;
        };
        qb.where = () => qb;
        qb.andWhere = (_sql: string, p?: { changeIds?: string[] }) => {
          if (p?.changeIds) ids = p.changeIds;
          return qb;
        };
        qb.execute = async () => {
          rows.forEach((r) => {
            if (ids.includes(r.id)) r.is_active = selected;
          });
          written.push({ ids, selected });
        };
        return qb;
      }),
    };
    const owned = jest.fn(
      async ({ where }: { where: { category: { id: unknown } } }) =>
        (inList(where.category.id) ?? []).reduce(
          (n, id) => n + (ownedByCategory[id] ?? 0),
          0,
        ),
    );
    const manager = {
      getRepository: (e: { name: string }) =>
        e.name === 'Service' ? { count: owned } : repo,
    };
    const categories = {
      manager: { transaction: (cb: (m: unknown) => unknown) => cb(manager) },
    };
    return {
      service: new ServiceCategoryService(categories as never, {} as never),
      written,
    };
  }
  const r = (
    id: string,
    parent: string | null,
    is_active: boolean,
    tenantId = TENANT,
  ): SelRow => ({ id, name: id, parent_id: parent, is_active, tenantId });

  it('selecting a subcategory also selects its (unselected) main', async () => {
    const rows = [
      r('m1', null, false),
      r('s1', 'm1', false),
      r('s2', 'm1', false),
    ];
    const { service } = buildSel(rows);
    const out = await service.setSelection(TENANT, ['s1'], true);
    expect(out.changed).toBe(2);
    expect(rows.map((x) => [x.id, x.is_active])).toEqual([
      ['m1', true],
      ['s1', true],
      ['s2', false],
    ]);
  });

  it('deselecting a main also deselects its subcategories', async () => {
    const rows = [
      r('m1', null, true),
      r('s1', 'm1', true),
      r('s2', 'm1', true),
      r('m2', null, true),
    ];
    const { service } = buildSel(rows);
    await service.setSelection(TENANT, ['m1'], false);
    expect(rows.map((x) => x.is_active)).toEqual([false, false, false, true]);
  });

  it('is idempotent: rows already in the target state are not rewritten', async () => {
    const rows = [r('m1', null, true), r('s1', 'm1', true)];
    const { service, written } = buildSel(rows);
    const out = await service.setSelection(TENANT, ['s1'], true);
    expect(out.changed).toBe(0);
    expect(written).toHaveLength(0);
  });

  it('404s on an id from another clinic and changes nothing (no partial write)', async () => {
    const rows = [r('m1', null, false), r('x1', null, false, 'other-tenant')];
    const { service, written } = buildSel(rows);
    expect(await code(service.setSelection(TENANT, ['m1', 'x1'], true))).toBe(
      ErrorCode.NOT_FOUND,
    );
    expect(written).toHaveLength(0);
    expect(rows[0].is_active).toBe(false);
  });

  it('refuses to deselect a category that still owns services (409) and writes nothing', async () => {
    const rows = [r('m1', null, true), r('s1', 'm1', true)];
    const { service, written } = buildSel(rows, { s1: 3 });
    expect(await code(service.setSelection(TENANT, ['m1'], false))).toBe(
      ErrorCode.CONFLICT,
    );
    expect(written).toHaveLength(0);
    expect(rows.every((x) => x.is_active)).toBe(true);
  });
});
