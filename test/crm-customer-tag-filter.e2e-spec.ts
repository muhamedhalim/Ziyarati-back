/**
 * CRM customer search by tag — real-PostgreSQL proof of tag filtering:
 * single tag, multiple tags (ANY), tag removal, search + status + pagination
 * combined, full tag list preserved on matched rows, and tenant isolation.
 */
import { randomUUID } from 'node:crypto';

import { createE2eApp, cleanupTenant, type E2eApp } from './utils/whatsapp-e2e-app';
import { Tenant } from '../src/entities/SaaS-Core/Tenant';
import { Customer } from '../src/entities/CRM/Customer';
import { CustomerTag } from '../src/entities/CRM/CustomerTag';
import { TenantApprovalStatus } from '../src/entities/enums';
import { CustomerService } from '../src/modules/crm/customer.service';
import { CustomerTagRelationService } from '../src/modules/crm/customer-tag-relation.service';

const M = randomUUID().slice(0, 8);

describe('CRM customer tag filter — real Postgres', () => {
  let e2e: E2eApp;
  let customers: CustomerService;
  let rels: CustomerTagRelationService;
  let tenantA: string;
  let tenantB: string;
  const c: Record<string, Customer> = {};
  const tag: Record<string, CustomerTag> = {};
  let foreignTag: CustomerTag;
  let n = 0;

  const mkTenant = async (label: string) => {
    const repo = e2e.dataSource.getRepository(Tenant);
    return (
      await repo.save(
        repo.create({
          name: `E2E ${label} ${M}`,
          slug: `e2e-${label}-${M}`,
          contact_email: `${label}-${M}@example.test`,
          approval_status: TenantApprovalStatus.APPROVED,
          is_active: true,
        }),
      )
    ).id;
  };
  const mkCustomer = async (tenantId: string, name: string, active = true) => {
    const repo = e2e.dataSource.getRepository(Customer);
    n += 1;
    return repo.save(
      repo.create({
        tenant: { id: tenantId } as Tenant,
        full_name: `${name} ${M}`,
        phone: `+9665${M.slice(0, 4)}${String(n).padStart(4, '0')}`,
        is_active: active,
      }),
    );
  };
  const mkTag = async (tenantId: string, name: string) => {
    const repo = e2e.dataSource.getRepository(CustomerTag);
    return repo.save(
      repo.create({ tenant: { id: tenantId } as Tenant, name: `${name}-${M}` }),
    );
  };
  const search = async (dto: Record<string, unknown>) => {
    const r = await customers.search(tenantA, { page: 1, limit: 20, ...dto } as any);
    return { ...r, ids: r.data.map((x) => x.id).sort() };
  };
  const ids = (...cs: Customer[]) => cs.map((x) => x.id).sort();

  beforeAll(async () => {
    e2e = await createE2eApp();
    customers = e2e.app.get(CustomerService, { strict: false });
    rels = e2e.app.get(CustomerTagRelationService, { strict: false });
    tenantA = await mkTenant('a');
    tenantB = await mkTenant('b');
    tag.vip = await mkTag(tenantA, 'vip');
    tag.chronic = await mkTag(tenantA, 'chronic');
    tag.unused = await mkTag(tenantA, 'unused');
    foreignTag = await mkTag(tenantB, 'vip');
    c.sara = await mkCustomer(tenantA, 'Sara');
    c.omar = await mkCustomer(tenantA, 'Omar');
    c.lina = await mkCustomer(tenantA, 'Lina', false);
    c.none = await mkCustomer(tenantA, 'Nobody');
    await rels.assign(tenantA, c.sara.id, tag.vip.id);
    await rels.assign(tenantA, c.sara.id, tag.chronic.id);
    await rels.assign(tenantA, c.omar.id, tag.chronic.id);
    await rels.assign(tenantA, c.lina.id, tag.vip.id);
  }, 60_000);

  afterAll(async () => {
    await cleanupTenant(e2e, tenantA);
    await cleanupTenant(e2e, tenantB);
    await e2e.app.close();
  }, 30_000);

  it('single tag returns exactly the customers holding it, with their FULL tag list', async () => {
    const r = await search({ tagIds: [tag.vip.id] });
    expect(r.ids).toEqual(ids(c.sara, c.lina));
    expect(r.total).toBe(2);
    const sara = r.data.find((x) => x.id === c.sara.id)!;
    expect(sara.tags!.map((t) => t.tag.id).sort()).toEqual(
      [tag.vip.id, tag.chronic.id].sort(),
    );
  });

  it('multiple tags = ANY of them, no duplicate rows, correct total', async () => {
    const r = await search({ tagIds: [tag.vip.id, tag.chronic.id] });
    expect(r.ids).toEqual(ids(c.sara, c.omar, c.lina));
    expect(r.total).toBe(3);
    expect(r.data).toHaveLength(3);
  });

  it('tag with no customers returns nothing', async () => {
    const r = await search({ tagIds: [tag.unused.id] });
    expect(r.data).toHaveLength(0);
    expect(r.total).toBe(0);
  });

  it('removing the filter returns everyone; removing an assignment updates results', async () => {
    expect((await search({})).total).toBe(4);
    await rels.remove(tenantA, c.omar.id, tag.chronic.id);
    expect((await search({ tagIds: [tag.chronic.id] })).ids).toEqual(ids(c.sara));
    await rels.assign(tenantA, c.omar.id, tag.chronic.id);
  });

  it('combines with text search and active flag', async () => {
    expect((await search({ tagIds: [tag.vip.id], q: 'sara' })).ids).toEqual(ids(c.sara));
    expect((await search({ tagIds: [tag.vip.id], isActive: true })).ids).toEqual(ids(c.sara));
    expect((await search({ tagIds: [tag.vip.id], isActive: false })).ids).toEqual(ids(c.lina));
    expect((await search({ tagIds: [tag.chronic.id], q: 'lina' })).total).toBe(0);
  });

  it('paginates over tag-filtered results with a stable total', async () => {
    const p1 = await search({ tagIds: [tag.vip.id, tag.chronic.id], limit: 2, page: 1 });
    const p2 = await search({ tagIds: [tag.vip.id, tag.chronic.id], limit: 2, page: 2 });
    expect(p1.total).toBe(3);
    expect(p1.data).toHaveLength(2);
    expect(p2.data).toHaveLength(1);
    expect(new Set([...p1.ids, ...p2.ids]).size).toBe(3);
  });

  it('never exposes another clinic\'s customers or tags', async () => {
    const other = await mkCustomer(tenantB, 'Other');
    await rels.assign(tenantB, other.id, foreignTag.id);
    // tenant B's tag id used by tenant A matches nothing
    expect((await search({ tagIds: [foreignTag.id] })).total).toBe(0);
    // tenant A cannot assign tenant B's tag
    await expect(rels.assign(tenantA, c.sara.id, foreignTag.id)).rejects.toBeDefined();
    // unfiltered search never contains tenant B's customer
    expect((await search({})).ids).not.toContain(other.id);
  });
});
