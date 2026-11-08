import { AppError, ErrorCode } from '../../common/errors';
import { ServiceCategoryService } from './service-category.service';
const TENANT = 'tenant-1';
type Row = Record<string, unknown> & { id: string };

async function code(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (e) {
    return (e as AppError).code ?? (e as AppError).message;
  }
  return 'NO_ERROR';
}

describe('ServiceCategoryService — directory is read-only (selection only)', () => {
  it.each(['create', 'update', 'remove'])('no longer exposes %s', (method) => {
    const svc = new ServiceCategoryService({} as never, {} as never);
    expect((svc as unknown as Record<string, unknown>)[method]).toBeUndefined();
  });

  it('keeps the read + selection API other features rely on', () => {
    const svc = new ServiceCategoryService({} as never, {} as never);
    for (const m of [
      'list',
      'getDetails',
      'setSelection',
      'count',
      'findOneOrThrow',
      'idsWithSubcategories',
    ]) {
      expect(typeof (svc as unknown as Record<string, unknown>)[m]).toBe(
        'function',
      );
    }
  });
});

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
