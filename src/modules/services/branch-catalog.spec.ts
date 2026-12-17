import * as fs from 'node:fs';
import * as path from 'node:path';

import { PublicDiscoveryService } from '../public-discovery/public-discovery.service';
import {
  LIVE_CATEGORY_SQL,
  resolveBranchOffers,
  setServiceBranches,
  unbookableReasonSql,
} from './branch-catalog';
import { ErrorCode } from '../../common/errors';

/**
 * The branch catalogue rule (audit S-04/S-06, task 2.3; owner decisions D4,
 * D8). One owner, `branch-catalog.ts`; these tests pin the rule itself, that
 * every reader takes it from there, and that the two service lists (website /
 * assistants vs WhatsApp) differ only by the D4 bookable flag.
 */

describe('resolveBranchOffers (the TS twin the booking write uses)', () => {
  const rows = [
    { serviceId: 'priced', branchId: 'b1', price: '120.00' },
    { serviceId: 'priced', branchId: 'b2', price: 90 },
    { serviceId: 'elsewhere', branchId: 'b2', price: '50' },
  ];

  it('a service with no price rows is offered everywhere at its own price', () => {
    const offers = resolveBranchOffers(rows, ['plain'], 'b1');
    expect(offers.get('plain')).toEqual({
      offered: true,
      branchPrice: undefined,
    });
  });

  it('a configured service is offered at its branches, at that branch price', () => {
    expect(resolveBranchOffers(rows, ['priced'], 'b1').get('priced')).toEqual({
      offered: true,
      branchPrice: 120,
    });
    expect(resolveBranchOffers(rows, ['priced'], 'b2').get('priced')).toEqual({
      offered: true,
      branchPrice: 90,
    });
  });

  it('a link without a price offers the service here at its own price, never at 0', () => {
    const linked = [{ serviceId: 'linked', branchId: 'b1', price: null }];
    expect(resolveBranchOffers(linked, ['linked'], 'b1').get('linked')).toEqual(
      { offered: true, branchPrice: undefined },
    );
    expect(
      resolveBranchOffers(linked, ['linked'], 'b2').get('linked')?.offered,
    ).toBe(false);
  });

  it('a service configured only for other branches is not offered here', () => {
    expect(
      resolveBranchOffers(rows, ['elsewhere'], 'b1').get('elsewhere'),
    ).toEqual({ offered: false, branchPrice: undefined });
  });
});

describe('setServiceBranches (the one writer of the links)', () => {
  it('refuses a branch the clinic does not own, before touching any link', async () => {
    const query = jest.fn(async (sql: string) =>
      sql.includes('FROM branches') ? [{ id: 'b1' }] : [],
    );
    await expect(
      setServiceBranches({ query } as never, 't1', 's1', ['b1', 'foreign']),
    ).rejects.toMatchObject({ code: ErrorCode.NOT_FOUND });
    const sqls = query.mock.calls.map(([sql]) => sql);
    expect(sqls.some((s) => /DELETE|INSERT/.test(s))).toBe(false);
  });

  it('null clears every link: offered at every branch', async () => {
    const query = jest.fn(async (..._args: unknown[]) => []);
    await setServiceBranches({ query } as never, 't1', 's1', null);
    const del = query.mock.calls.find(([s]) => String(s).includes('DELETE'));
    expect(del?.[1]).toEqual(['t1', 's1', []]);
    expect(query.mock.calls.some(([s]) => String(s).includes('INSERT'))).toBe(
      false,
    );
  });
});

describe('unbookableReasonSql (D4)', () => {
  const sql = unbookableReasonSql('$1', '$2');

  it('names every reason, VARIABLE price first, and is NULL when bookable', () => {
    const order = ['VARIABLE_PRICE', 'NO_DURATION', 'NO_PROVIDER'].map((r) =>
      sql.indexOf(`'${r}'`),
    );
    expect(order.every((i) => i > 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    expect(sql).not.toMatch(/ELSE/);
  });

  it('judges the provider within the caller tenant and branch only', () => {
    expect(sql).toContain('cat_sp."tenantId" = $1');
    expect(sql).toContain('cat_ss."branchId" = $2');
  });
});

describe('the readers take the rule from branch-catalog.ts (no private copies)', () => {
  const src = path.resolve(__dirname, '..');
  const read = (f: string) => fs.readFileSync(path.join(src, f), 'utf8');

  it.each([
    ['appointment/appointment-write-support.ts', 'resolveBranchOffers'],
    // The discovery service is split over units (audit P-02).
    ['public-discovery/public-discovery.shared.ts', 'branchOffersServiceSql'],
    ['public-discovery/clinic-facts.ts', 'unbookableReasonSql'],
    ['marketplace-listing/listing-readiness.service.ts', 'offeredAtBranchSql'],
    ['services/service.service.ts', 'offeredAtBranchSql'],
  ])('%s uses %s', (file, fn) => {
    const text = read(file);
    expect(text).toMatch(
      /from '\.\.\/services\/branch-catalog'|from '\.\/branch-catalog'/,
    );
    expect(text).toContain(`${fn}(`);
  });

  it('nobody else spells out the "offered unless configured elsewhere" predicate', () => {
    const offenders: string[] = [];
    const walk = (dir: string) => {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, e.name);
        if (e.isDirectory()) walk(full);
        else if (
          full.endsWith('.ts') &&
          !full.endsWith('.spec.ts') &&
          !full.endsWith('branch-catalog.ts') &&
          /sp2\."serviceId"|configuredAnywhere/.test(
            fs.readFileSync(full, 'utf8'),
          )
        )
          offenders.push(path.relative(src, full));
      }
    };
    walk(src);
    expect(offenders).toEqual([]);
  });
});

describe('PublicDiscoveryService: the two branch service lists share one rule (D4/D8)', () => {
  function build(rows: Record<string, unknown>[]) {
    const query = jest.fn().mockResolvedValue(rows);
    const service = new PublicDiscoveryService({ query } as never, {} as never);
    return { service, query };
  }

  it('listBranchServices flags unbookable services instead of hiding them', async () => {
    const { service, query } = build([
      {
        id: 'a',
        name: 'Cleaning',
        duration_minutes: 30,
        price: '100',
        pricing_type: 'FIXED',
        unbookable_reason: null,
      },
      {
        id: 'b',
        name: 'Implant',
        duration_minutes: 60,
        price: null,
        pricing_type: 'VARIABLE',
        unbookable_reason: 'VARIABLE_PRICE',
      },
    ]);

    const list = await service.listBranchServices('t1', 'b1');

    expect(list.map((s) => [s.id, s.bookable, s.unbookableReason])).toEqual([
      ['a', true, null],
      ['b', false, 'VARIABLE_PRICE'],
    ]);
    const [sql, params] = query.mock.calls[0];
    expect(sql).toContain(LIVE_CATEGORY_SQL);
    expect(sql).toContain('AS unbookable_reason');
    expect(params).toEqual(['t1', 'b1']);
  });

  it('an exact id lookup is tenant-scoped and not cut by the 50-row list cap', async () => {
    const { service, query } = build([]);
    await service.listBranchServices('t1', 'b1', { serviceIds: ['x', 'y'] });
    const [sql, params] = query.mock.calls[0];
    expect(sql).toContain('s."tenantId" = $1');
    expect(sql).toContain('s.id = ANY($3::uuid[])');
    expect(sql).toContain('LIMIT 200');
    expect(params).toEqual(['t1', 'b1', ['x', 'y']]);
  });

  it('the WhatsApp catalogue is the bookable subset: same filters, same reason test', async () => {
    const { service, query } = build([]);
    await service.listBranchBookableCatalog('t1', 'b1');
    const [sql] = query.mock.calls[0];
    expect(sql).toContain(LIVE_CATEGORY_SQL);
    expect(sql).toContain(`(${unbookableReasonSql('$1', '$2')}) IS NULL`);
  });
});
