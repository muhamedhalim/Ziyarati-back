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
