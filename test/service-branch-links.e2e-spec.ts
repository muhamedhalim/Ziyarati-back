/**
 * Service ↔ branch links (2026-12-17), end to end on real PostgreSQL: the clinic
 * links a service through the API, and the dashboard selector, the booking write,
 * Ziyara Booking and the WhatsApp assistant must all give the same answer.
 */
import { randomUUID } from 'node:crypto';
import request from 'supertest';

import {
  authHeader,
  cleanupTenant,
  createE2eApp,
  createOwnerFixture,
  type E2eApp,
  type OwnerFixture,
} from './utils/whatsapp-e2e-app';
import { publicBookingDate } from './utils/public-booking-window';
import { PublicDiscoveryService } from '../src/modules/public-discovery/public-discovery.service';
import {
  AiToolDispatchService,
  type ToolContext,
} from '../src/modules/ai/tools/ai-tool-dispatch.service';
import { AI_TOOL } from '../src/modules/ai/tools/ai-tools.constants';

const API = '/api/v1';

describe('Service ↔ branch links', () => {
  let e2e: E2eApp;
  let owner: OwnerFixture;
  let other: OwnerFixture;
  let discovery: PublicDiscoveryService;
  let tools: AiToolDispatchService;
  let north: string;
  let south: string;
  let foreignBranch: string;
  let staffId: string;
  let customerId: string;
  let categoryId: string;

  const sql = (q: string, p: unknown[] = []) => e2e.dataSource.query(q, p);
  const insert = async (q: string, p: unknown[]): Promise<string> =>
    (await sql(`${q} RETURNING id`, p))[0].id as string;
  const call = (
    method: 'get' | 'post' | 'patch' | 'put' | 'delete',
    path: string,
    body?: object,
    as: OwnerFixture = owner,
  ) => {
    const r = request(e2e.app.getHttpServer())
      [method](`${API}${path}`)
      .set(...authHeader(as.token));
    return body ? r.send(body) : r;
  };

  const addBranch = (tenantId: string, name: string) =>
    insert(
      `INSERT INTO branches ("tenantId", name, timezone, is_active)
       VALUES ($1, $2, 'Asia/Riyadh', true)`,
      [tenantId, name],
    );

  /** Creates a service through the API and returns the response body. */
  const create = async (name: string, extra: object = {}) => {
    const res = await call('post', '/services', {
      name: `${name} ${randomUUID().slice(0, 6)}`,
      durationMinutes: 30,
      basePrice: 100,
      categoryId,
      ...extra,
    });
    expect(res.body).toMatchObject({ id: expect.any(String) });
    expect(res.status).toBe(201);
    return res.body as {
      id: string;
      name: string;
      branch_ids: string[] | null;
    };
  };

  const patch = (id: string, body: object) =>
    call('patch', `/services/${id}`, body);

  /** What every channel offers at `branchId`. They must be the same set. */
  const offeredAt = async (branchId: string): Promise<string[]> => {
    const sorted = (rows: { id: string }[]) => rows.map((r) => r.id).sort();
    const [dashboard, ziyara, whatsapp] = await Promise.all([
      call('get', `/services/available?limit=200&branchId=${branchId}`),
      discovery.listBranchServices(owner.tenantId, branchId),
      discovery.listBranchBookableCatalog(owner.tenantId, branchId),
    ]);
    expect(dashboard.status).toBe(200);
    expect(sorted(ziyara)).toEqual(sorted(dashboard.body));
    expect(sorted(whatsapp)).toEqual(sorted(dashboard.body));
    return sorted(dashboard.body);
  };

  const runTool = (name: string, args: object) => {
    const ctx: ToolContext = {
      tenantId: owner.tenantId,
      actorUserId: owner.userId,
      permissions: ['services.read'],
      aiConversationId: randomUUID(),
      allowedTools: [name],
    };
    return tools.execute(ctx, {
      id: randomUUID(),
      name,
      arguments: JSON.stringify(args),
    });
  };
  /** The staff / WhatsApp assistant's `list_clinic_services`. */
  const listClinicServices = (args: object = {}) =>
    runTool(AI_TOOL.LIST_CLINIC_SERVICES, args);

  let slot = 0;
  const book = (branchId: string, serviceId: string) => {
    const hour = 9 + Math.floor(slot / 2);
    const minute = slot++ % 2 ? '30' : '00';
    return call('post', '/appointments', {
      branchId,
      customerId,
      staffId,
      serviceIds: [serviceId],
      startAt: `${publicBookingDate(3)}T${String(hour).padStart(2, '0')}:${minute}:00+03:00`,
    });
  };

  beforeAll(async () => {
    e2e = await createE2eApp();
    discovery = e2e.app.get(PublicDiscoveryService);
    tools = e2e.app.get(AiToolDispatchService);
    owner = await createOwnerFixture(e2e, 'svc-branch');
    other = await createOwnerFixture(e2e, 'svc-branch-other');
    await sql(
      `INSERT INTO tenant_settings (tenant_id, public_booking_enabled) VALUES ($1, true)
       ON CONFLICT (tenant_id) DO UPDATE SET public_booking_enabled = true`,
      [owner.tenantId],
    );
    north = await addBranch(owner.tenantId, 'North');
    south = await addBranch(owner.tenantId, 'South');
    foreignBranch = await addBranch(other.tenantId, 'Foreign');
    categoryId = await insert(
      `INSERT INTO service_categories ("tenantId", name, is_active) VALUES ($1, 'Dental', true)`,
      [owner.tenantId],
    );
    customerId = await insert(
      `INSERT INTO customers ("tenantId", full_name, phone) VALUES ($1, 'Patient', '+966500001234')`,
      [owner.tenantId],
    );
    const added = await call('post', '/staff/from-new-user', {
      email: `sb-${randomUUID().slice(0, 8)}@example.test`,
      fullName: 'Dr Links',
      roleSlug: 'doctor',
      professionalTitle: 'PHYSICIAN',
      classificationIds: [categoryId],
      branchIds: [north, south],
    });
    expect(added.status).toBe(201);
    staffId = added.body.profile.id;
    for (const [branch, from, to] of [
      [north, '08:00', '15:00'],
      [south, '15:00', '22:00'],
    ])
      await sql(
        `INSERT INTO staff_schedules ("tenantId", "branchId", "staffId", day_of_week, start_time, end_time, is_active)
         SELECT $1, $2, $3, d, $4, $5, true FROM generate_series(0, 6) d`,
        [owner.tenantId, branch, staffId, from, to],
      );
    await sql(
      `UPDATE staff_profiles SET is_available_for_booking = true WHERE id = $1`,
      [staffId],
    );
  }, 120_000);

  afterAll(async () => {
    await cleanupTenant(e2e, owner.tenantId);
    await cleanupTenant(e2e, other.tenantId);
    await e2e.app.close();
  }, 120_000);

  it('a linked service is offered only at its branches; a shared one at all — on every channel', async () => {
    const shared = await create('Shared');
    const northOnly = await create('North only', { branchIds: [north] });
    const both = await create('Both', { branchIds: [north, south] });
    expect(shared.branch_ids).toBeNull();
    expect(northOnly.branch_ids).toEqual([north]);
    expect([...both.branch_ids!].sort()).toEqual([north, south].sort());

    const atNorth = await offeredAt(north);
    const atSouth = await offeredAt(south);
    expect(atNorth).toEqual(
      expect.arrayContaining([shared.id, northOnly.id, both.id]),
    );
    expect(atSouth).toEqual(expect.arrayContaining([shared.id, both.id]));
    expect(atSouth).not.toContain(northOnly.id);
  });

  it('the booking write refuses a service at a branch it is not linked to', async () => {
    const svc = await create('Bookable north', { branchIds: [north] });
    const refused = await book(south, svc.id);
    expect(refused.status).toBe(422);
    const booked = await book(north, svc.id);
    expect(booked.status).toBe(201);
    // A link carries no price: charged the service's own price, never 0.
    expect(Number(booked.body.total_amount)).toBe(100);
  });

  it('changing the links is reflected on every channel at once', async () => {
    const svc = await create('Moves', { branchIds: [north] });
    const moved = await patch(svc.id, { branchIds: [south] });
    expect(moved.body.branch_ids).toEqual([south]);
    expect(await offeredAt(north)).not.toContain(svc.id);
    expect(await offeredAt(south)).toContain(svc.id);

    // An edit that does not mention branches leaves the links alone.
    await patch(svc.id, { basePrice: 150 });
    expect((await call('get', `/services/${svc.id}`)).body.branch_ids).toEqual([
      south,
    ]);
    const [row] = await discovery.listBranchServices(owner.tenantId, south, {
      serviceIds: [svc.id],
    });
    expect(row.price).toBe(150);

    const everywhere = await patch(svc.id, { branchIds: null });
    expect(everywhere.body.branch_ids).toBeNull();
    expect(await offeredAt(north)).toContain(svc.id);
    expect(await offeredAt(south)).toContain(svc.id);

    expect((await call('delete', `/services/${svc.id}`)).status).toBe(200);
    expect(await offeredAt(north)).not.toContain(svc.id);
  });

  it('the links work together with an offer', async () => {
    const svc = await create('Offer', {
      branchIds: [north],
      promoPrice: 60,
      promoStartsAt: new Date(Date.now() - 3_600_000).toISOString(),
      promoEndsAt: new Date(Date.now() + 86_400_000).toISOString(),
    });
    const [row] = await discovery.listBranchServices(owner.tenantId, north, {
      serviceIds: [svc.id],
    });
    expect(row.price).toBe(60);
    // Re-saving the links with the offer live is not refused as "branch-priced".
    expect((await patch(svc.id, { branchIds: [north, south] })).status).toBe(
      200,
    );
  });

  it('keeps a branch price set earlier when that branch stays linked', async () => {
    const svc = await create('Priced', { branchIds: [north] });
    await sql(`UPDATE service_prices SET price = 240 WHERE "serviceId" = $1`, [
      svc.id,
    ]);
    await patch(svc.id, { branchIds: [north, south] });
    const price = async (branch: string) =>
      (
        await discovery.listBranchServices(owner.tenantId, branch, {
          serviceIds: [svc.id],
        })
      )[0].price;
    expect(await price(north)).toBe(240);
    expect(await price(south)).toBe(100);
  });

  it('unlinking a branch leaves a visit already booked there editable', async () => {
    const svc = await create('Booked then moved', { branchIds: [north] });
    const extra = await create('Extra');
    const booked = await book(north, svc.id);
    expect(booked.status).toBe(201);
    slot++; // the visit below grows into the next half hour
    await patch(svc.id, { branchIds: [south] });
    const path = `/appointments/${booked.body.id}/services`;
    expect((await book(north, svc.id)).status).toBe(422);
    const edited = await call('put', path, { serviceIds: [svc.id, extra.id] });
    expect(edited.status).toBeLessThan(300);
  });

  it('refuses another clinic’s branch and an empty list, and saves nothing', async () => {
    const name = `Foreign link ${randomUUID().slice(0, 6)}`;
    const res = await call('post', '/services', {
      name,
      durationMinutes: 30,
      branchIds: [north, foreignBranch],
    });
    expect(res.status).toBe(404);
    expect(
      await sql(`SELECT 1 FROM services WHERE name = $1`, [name]),
    ).toHaveLength(0);

    const svc = await create('Own', { branchIds: [north] });
    expect((await patch(svc.id, { branchIds: [foreignBranch] })).status).toBe(
      404,
    );
    expect((await patch(svc.id, { branchIds: [] })).status).toBe(400);
    expect((await call('get', `/services/${svc.id}`)).body.branch_ids).toEqual([
      north,
    ]);
    // ...nor may another clinic change or read it.
    expect(
      (await call('patch', `/services/${svc.id}`, { branchIds: null }, other))
        .status,
    ).toBe(404);
    const foreign = await call(
      'get',
      `/services/available?limit=200&branchId=${north}`,
      undefined,
      other,
    );
    expect(foreign.body).toEqual([]);
  });

  it('two concurrent edits never merge their branch sets', async () => {
    const svc = await create('Race', { branchIds: [north] });
    for (let i = 0; i < 5; i++) {
      await Promise.all([
        patch(svc.id, { branchIds: [north] }),
        patch(svc.id, { branchIds: [south] }),
      ]);
      const rows = await sql(
        `SELECT 1 FROM service_prices WHERE "serviceId" = $1 AND is_active`,
        [svc.id],
      );
      expect(rows).toHaveLength(1);
    }
  });

  it('the assistant’s clinic-wide list names the branches of a limited service', async () => {
    const limited = await create('Limited', { branchIds: [north] });
    const shared = await create('Everywhere');
    const res = (await listClinicServices()) as unknown as {
      services: { id: string; onlyAtBranches?: string[] }[];
      guidance: string;
    };
    const find = (id: string) => res.services.find((s) => s.id === id);
    expect(find(limited.id)?.onlyAtBranches).toEqual(['North']);
    expect(find(shared.id)).not.toHaveProperty('onlyAtBranches');
    expect(res.guidance).toContain('onlyAtBranches');

    const atSouth = (await listClinicServices({
      branchId: south,
    })) as unknown as { services: { id: string }[] };
    expect(atSouth.services.map((s) => s.id)).not.toContain(limited.id);

    // Ziyara Booking's clinic-wide preview says so too.
    const details = (await runTool(AI_TOOL.GET_CLINIC_DETAILS, {
      clinicId: owner.tenantId,
    })) as unknown as {
      success: boolean;
      branchLimitedServices: { name: string; onlyAtBranches: string[] }[];
    };
    expect(details.success).toBe(true);
    expect(details.branchLimitedServices).toContainEqual({
      name: limited.name,
      onlyAtBranches: ['North'],
    });
    expect(details.branchLimitedServices.map((s) => s.name)).not.toContain(
      shared.name,
    );
  });

  it('the public clinic page lists a limited service at its branch only, at its price', async () => {
    const svc = await create('Page', { branchIds: [north] });
    const detail = (await discovery.marketplaceClinicDetail(owner.tenantId, {
      servicesPageSize: 50,
    })) as unknown as {
      services: {
        items: { id: string; prices: { branchId: string; price: number }[] }[];
      };
    };
    const item = detail.services.items.find((s) => s.id === svc.id);
    expect(item?.prices).toEqual([{ branchId: north, price: 100 }]);
  });

  it('a waitlist entry cannot wait for a branch that does not offer the service', async () => {
    const svc = await create('Waitlist', { branchIds: [north] });
    const wait = (preferredBranchId: string) =>
      call('post', '/waitlist', {
        customerId,
        serviceId: svc.id,
        preferredBranchId,
      });
    expect((await wait(south)).status).toBe(422);
    expect((await wait(north)).status).toBe(201);
  });
});
