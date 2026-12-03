/**
 * What the assistant reads about a clinic comes from the clinic's own records,
 * live — real PostgreSQL, the real discovery queries and tool dispatcher.
 */
import { randomUUID } from 'node:crypto';

import { createE2eApp, type E2eApp } from './utils/whatsapp-e2e-app';
import { teardownTenants } from './utils/tenant-teardown';
import { PHYSICIAN_PROFILE } from './utils/medical-profile';
import { removeSyntheticNphiesRows } from '../src/modules/nphies/test-support/nphies-test-cleanup';
import { PublicDiscoveryService } from '../src/modules/public-discovery/public-discovery.service';
import {
  AiToolDispatchService,
  type ToolContext,
} from '../src/modules/ai/tools/ai-tool-dispatch.service';
import { AI_TOOL } from '../src/modules/ai/tools/ai-tools.constants';
import { FreeAccessOverrideService } from '../src/modules/subscription-billing/free-access-override.service';
import { ErrorCode } from '../src/common/errors';

describe('AI live clinic data — real Postgres', () => {
  const SUITE = randomUUID().slice(0, 8);
  let e2e: E2eApp;
  let discovery: PublicDiscoveryService;
  let tools: AiToolDispatchService;
  const tenantIds: string[] = [];
  const payerIds: string[] = [];
  let specialtyId: string;
  let a: Clinic;
  let b: Clinic;

  interface Clinic {
    tenantId: string;
    main: string;
    north?: string;
  }

  const sql = (q: string, p: unknown[] = []) => e2e.dataSource.query(q, p);
  const insert = async (q: string, p: unknown[]): Promise<string> =>
    ((await sql(`${q} RETURNING id`, p)) as { id: string }[])[0].id;

  const addBranch = (tenantId: string, name: string) =>
    insert(
      `INSERT INTO branches ("tenantId", name, timezone, is_active)
       VALUES ($1, $2, 'Asia/Riyadh', true)`,
      [tenantId, name],
    );

  async function makeClinic(
    label: string,
    twoBranches = false,
  ): Promise<Clinic> {
    const tenantId = await insert(
      `INSERT INTO tenants (name, slug, contact_email, approval_status, is_active)
       VALUES ($1, $2, $3, 'APPROVED', true)`,
      [
        `E2E ${label}`,
        `e2e-live-${label}-${SUITE}`,
        `${label}-${SUITE}@example.test`,
      ],
    );
    tenantIds.push(tenantId);
    await e2e.app.get(FreeAccessOverrideService).grant(tenantId, {
      reason: `e2e ${SUITE}`,
      durationDays: null,
    });
    await sql(
      `INSERT INTO tenant_settings (tenant_id, public_booking_enabled, cancellation_hours,
                                    self_cancellation_enabled)
       VALUES ($1, true, 12, true)`,
      [tenantId],
    );
    const main = await addBranch(tenantId, `${label} Main`);
    const north = twoBranches
      ? await addBranch(tenantId, `${label} North`)
      : undefined;
    return { tenantId, main, north };
  }

  const addService = (tenantId: string, name: string, categoryId?: string) =>
    insert(
      `INSERT INTO services ("tenantId", name, public_slug, duration_minutes, base_price,
                             is_active, "categoryId")
       VALUES ($1, $2, $3, 30, 100, true, $4)`,
      [tenantId, name, `s-${randomUUID().slice(0, 12)}`, categoryId ?? null],
    );

  const addCategory = (tenantId: string, name: string, parentId?: string) =>
    insert(
      `INSERT INTO service_categories ("tenantId", name, is_active, "parentId")
       VALUES ($1, $2, true, $3)`,
      [tenantId, `${name} ${randomUUID().slice(0, 6)}`, parentId ?? null],
    );

  async function addDoctor(tenantId: string, branchId: string, name: string) {
    const userId = await insert(
      `INSERT INTO users ("tenantId", email, full_name, phone, is_active)
       VALUES ($1, $2, $3, '+966500009999', true)`,
      [tenantId, `${randomUUID().slice(0, 12)}@private.test`, name],
    );
    const staffId = await insert(
      `INSERT INTO staff_profiles ("tenantId", user_id, public_slug, is_available_for_booking,
                                   is_medical_provider, professional_title)
       VALUES ($1, $2, $3, true, $4, $5)`,
      [
        tenantId,
        userId,
        `dr-${randomUUID().slice(0, 12)}`,
        PHYSICIAN_PROFILE.is_medical_provider,
        PHYSICIAN_PROFILE.professional_title,
      ],
    );
    await sql(
      `INSERT INTO staff_schedules ("tenantId", "staffId", "branchId", day_of_week,
                                    start_time, end_time, is_active)
       VALUES ($1, $2, $3, 1, '08:00', '16:00', true)`,
      [tenantId, staffId, branchId],
    );
    return staffId;
  }

  /** A holiday `offset` days (SQL) from today in the clinic's time zone. */
  const addHoliday = (
    tenantId: string,
    name: string,
    offset: string,
    branch?: string,
    recurring = false,
  ) =>
    sql(
      `INSERT INTO holidays ("tenantId", "branchId", name, date, is_recurring)
       VALUES ($1, $2, $3, ((now() AT TIME ZONE 'Asia/Riyadh')::date + ${offset})::date, $4)`,
      [tenantId, branch ?? null, name, recurring],
    );

  const addProfile = (tenantId: string, environment: string, branch?: string) =>
    insert(
      `INSERT INTO nphies_provider_profiles ("tenantId", "branchId", environment,
               licence_system, licence_value, display_name)
       VALUES ($1, $2, $3, 'https://example.invalid/sys', $4, 'Synthetic')`,
      [
        tenantId,
        branch ?? null,
        environment,
        `LIVE-${randomUUID().slice(0, 10)}`,
      ],
    );

  /** Registers a synthetic payer and links the clinic's profile to it. */
  const linkPayer = async (
    tenantId: string,
    profileId: string,
    environment: string,
    name: string,
    active = true,
  ) => {
    const payer = await insert(
      `INSERT INTO nphies_payers (environment, licence_system, licence_value, name_en, kind)
       VALUES ($1, 'https://example.invalid/sys', $2, $3, 'HIC')`,
      [environment, `LIVE-P-${randomUUID().slice(0, 10)}`, name],
    );
    payerIds.push(payer);
    await sql(
      `INSERT INTO nphies_tenant_payers ("tenantId", provider_profile_id, payer_id,
               is_active, contract_reference)
       VALUES ($1, $2, $3, $4, 'SECRET-CONTRACT')`,
      [tenantId, profileId, payer, active],
    );
  };

  /** The service names every AI-facing list returns for a clinic right now. */
  async function offered(c: Clinic) {
    const [clinicWide, atMain, publicDetail] = await Promise.all([
      discovery.listTenantServices(c.tenantId),
      discovery.listBranchServices(c.tenantId, c.main),
      discovery.clinicDetail(c.tenantId),
    ]);
    const names = (rows: { name: string }[]) => rows.map((r) => r.name).sort();
    const result = names(clinicWide);
    // Staff / WhatsApp / widget must agree.
    expect(names(atMain)).toEqual(result);
    expect(names(publicDetail.services)).toEqual(result);
    return result;
  }

  beforeAll(async () => {
    e2e = await createE2eApp();
    discovery = e2e.app.get(PublicDiscoveryService);
    tools = e2e.app.get(AiToolDispatchService);
    a = await makeClinic('alpha', true);
    b = await makeClinic('beta');
  }, 120_000);

  afterAll(async () => {
    await removeSyntheticNphiesRows(e2e.dataSource, async (m) => {
      for (const table of [
        'nphies_tenant_payers',
        'nphies_provider_profiles',
      ]) {
        await m.query(`DELETE FROM "${table}" WHERE "tenantId" = ANY($1)`, [
          tenantIds,
        ]);
      }
      await m.query(`DELETE FROM nphies_payers WHERE id = ANY($1)`, [payerIds]);
    });
    await teardownTenants(e2e.dataSource, tenantIds);
    if (specialtyId)
      await sql(`DELETE FROM specialties WHERE id = $1`, [specialtyId]);
    await e2e.app.close();
  }, 120_000);

  it('reflects a new, renamed, repriced, deactivated and deleted service at once', async () => {
    const id = await addService(a.tenantId, 'Cleaning');
    await expect(offered(a)).resolves.toEqual(['Cleaning']);

    await sql(
      `UPDATE services SET name = 'Deep Cleaning', base_price = 175 WHERE id = $1`,
      [id],
    );
    const [row] = await discovery.listBranchServices(a.tenantId, a.main);
    expect(row).toMatchObject({ name: 'Deep Cleaning', price: 175 });

    await sql(`UPDATE services SET is_active = false WHERE id = $1`, [id]);
    await expect(offered(a)).resolves.toEqual([]);

    await sql(
      `UPDATE services SET is_active = true, deleted_at = now() WHERE id = $1`,
      [id],
    );
    await expect(offered(a)).resolves.toEqual([]);
  });

  it('hides services of a category — or main category — the clinic has not selected', async () => {
    const main = await addCategory(a.tenantId, 'Dental');
    const sub = await addCategory(a.tenantId, 'Whitening', main);
    await addService(a.tenantId, 'In main', main);
    await addService(a.tenantId, 'In sub', sub);
    await addService(a.tenantId, 'Loose');
    await expect(offered(a)).resolves.toEqual(['In main', 'In sub', 'Loose']);

    await sql(`UPDATE service_categories SET is_active = false WHERE id = $1`, [
      sub,
    ]);
    await expect(offered(a)).resolves.toEqual(['In main', 'Loose']);

    await sql(
      `UPDATE service_categories SET is_active = (id = $1) WHERE id = ANY($2)`,
      [sub, [main, sub]],
    );
    await expect(offered(a)).resolves.toEqual(['Loose']);
  });

  it('keeps branch restrictions and branch prices to their branch', async () => {
    const id = await addService(a.tenantId, 'North only');
    await sql(
      `INSERT INTO service_prices ("tenantId", "serviceId", "branchId", price, is_active)
       VALUES ($1, $2, $3, 240, true)`,
      [a.tenantId, id, a.north],
    );
    const at = async (branch: string) =>
      (await discovery.listBranchServices(a.tenantId, branch)).find(
        (s) => s.id === id,
      );
    await expect(at(a.main)).resolves.toBeUndefined();
    await expect(at(a.north!)).resolves.toMatchObject({ price: 240 });
  });

  it('reflects doctors live, per branch, without private contact details', async () => {
    const doctor = await addDoctor(a.tenantId, a.main, 'Dr Live');
    const ids = async (rows: Promise<{ id: string }[]>) =>
      (await rows).map((r) => r.id);
    await expect(
      ids(discovery.listTenantDoctors(a.tenantId)),
    ).resolves.toContain(doctor);
    await expect(
      ids(discovery.listBranchDoctors(a.tenantId, a.main)),
    ).resolves.toContain(doctor);
    await expect(
      ids(discovery.listBranchDoctors(a.tenantId, a.north!)),
    ).resolves.toEqual([]);

    const json = JSON.stringify(await discovery.listTenantDoctors(a.tenantId));
    expect(json).not.toContain('@private.test');
    expect(json).not.toContain('500009999');

    await sql(
      `UPDATE staff_profiles SET is_available_for_booking = false WHERE id = $1`,
      [doctor],
    );
    await expect(
      ids(discovery.listTenantDoctors(a.tenantId)),
    ).resolves.not.toContain(doctor);
    await sql(
      `UPDATE staff_profiles SET is_available_for_booking = true, deleted_at = now() WHERE id = $1`,
      [doctor],
    );
    await expect(
      ids(discovery.listTenantDoctors(a.tenantId)),
    ).resolves.not.toContain(doctor);
  });

  it('never lets one clinic read another', async () => {
    await addService(b.tenantId, 'Beta secret');
    const mine = await discovery.listTenantServices(a.tenantId);
    expect(mine.map((s) => s.name)).not.toContain('Beta secret');
    // A foreign branch id never widens the query past the caller's own tenant.
    const mixed = await discovery.listBranchServices(b.tenantId, a.main);
    expect(mixed.map((s) => s.name)).toEqual(['Beta secret']);
    await expect(
      discovery.listBranchDoctors(b.tenantId, a.main),
    ).resolves.toEqual([]);
    await expect(
      discovery.branchInfo(a.main, { tenantId: b.tenantId }),
    ).rejects.toMatchObject({ code: ErrorCode.NOT_FOUND });
  });

  it('answers closures, policies, specialties and insurers for the branch', async () => {
    await addHoliday(a.tenantId, 'Clinic-wide', '3');
    await addHoliday(a.tenantId, 'North only', '4', a.north);
    await addHoliday(
      a.tenantId,
      'Yearly',
      `5 - interval '1 year'`,
      undefined,
      true,
    );
    await addHoliday(a.tenantId, 'Too far', '45');
    await addHoliday(a.tenantId, 'Past', '-2');

    specialtyId = await insert(
      `INSERT INTO specialties (slug, name_en, name_ar) VALUES ($1, 'E2E Dentistry', 'أسنان')`,
      [`e2e-dentistry-${SUITE}`],
    );
    await sql(
      `INSERT INTO tenant_specialties ("tenantId", "specialtyId", provenance)
       VALUES ($1, $2, 'ASSERTED')`,
      [a.tenantId, specialtyId],
    );

    const wide = await addProfile(a.tenantId, 'production');
    await linkPayer(a.tenantId, wide, 'production', 'Accepted Insurer');
    await linkPayer(a.tenantId, wide, 'production', 'Dropped Insurer', false);
    const northProfile = await addProfile(a.tenantId, 'production', a.north);
    await linkPayer(a.tenantId, northProfile, 'production', 'North Insurer');
    const simulated = await addProfile(a.tenantId, 'simulated');
    await linkPayer(a.tenantId, simulated, 'simulated', 'Simulator Insurer');
    const foreign = await addProfile(b.tenantId, 'production');
    await linkPayer(b.tenantId, foreign, 'production', 'Beta Insurer');

    const info = await discovery.branchInfo(a.main, { tenantId: a.tenantId });
    expect(info.upcomingClosures.map((c) => c.name)).toEqual([
      'Clinic-wide',
      'Yearly',
    ]);
    expect(info.policies).toMatchObject({
      cancellationHours: 12,
      selfCancellationEnabled: true,
      selfRescheduleEnabled: false,
      bookingConfirmation: 'AUTO',
    });
    expect(info.specialties).toEqual(['E2E Dentistry / أسنان']);
    expect(info.acceptedInsurance).toEqual(['Accepted Insurer']);
    expect(info.insuranceListConfigured).toBe(true);
    expect(JSON.stringify(info)).not.toContain('SECRET-CONTRACT');

    const north = await discovery.branchInfo(a.north!, {
      tenantId: a.tenantId,
    });
    expect(north.upcomingClosures.map((c) => c.name)).toEqual([
      'Clinic-wide',
      'North only',
      'Yearly',
    ]);
    expect(north.acceptedInsurance).toEqual([
      'Accepted Insurer',
      'North Insurer',
    ]);
  });

  it('says nothing is listed — not "none accepted" — for a clinic with no payers', async () => {
    const c = await makeClinic('gamma');
    await expect(
      discovery.branchInfo(c.main, { tenantId: c.tenantId }),
    ).resolves.toMatchObject({
      upcomingClosures: [],
      specialties: [],
      insuranceListConfigured: false,
      acceptedInsurance: [],
    });
    // Nothing of any other clinic's is counted.
    await expect(
      discovery.clinicDataSummary(c.tenantId),
    ).resolves.toMatchObject({
      services: { total: 0 },
      doctors: { total: 0 },
      branches: { total: 1, missingWorkingHours: 1 },
      insurance: { total: 0, configured: false },
      closures: { days: 0 },
    });
  });

  it('summarises exactly what the assistant can read — counts and gaps only', async () => {
    const c = await makeClinic('delta', true);
    const closed = await addBranch(c.tenantId, 'delta Closed');
    await sql(`UPDATE branches SET is_active = false WHERE id = $1`, [closed]);
    await sql(
      `INSERT INTO working_hours ("tenantId", "branchId", day_of_week, start_time, end_time, is_closed)
       VALUES ($1, $2, 1, '08:00', '16:00', false)`,
      [c.tenantId, c.main],
    );

    const described = await addService(c.tenantId, 'Described');
    await sql(`UPDATE services SET description = 'What it is' WHERE id = $1`, [
      described,
    ]);
    const blank = await addService(c.tenantId, 'Blank description');
    await sql(`UPDATE services SET description = $2 WHERE id = $1`, [
      blank,
      ' \n\t ',
    ]);
    const unpriced = await addService(c.tenantId, 'No price anywhere');
    const branchPriced = await addService(c.tenantId, 'Priced per branch');
    await sql(`UPDATE services SET base_price = NULL WHERE id = ANY($1)`, [
      [unpriced, branchPriced],
    ]);
    // A price only at a closed branch is no price the assistant can quote.
    for (const [service, branch] of [
      [branchPriced, c.north],
      [unpriced, closed],
    ]) {
      await sql(
        `INSERT INTO service_prices ("tenantId", "serviceId", "branchId", price, is_active)
         VALUES ($1, $2, $3, 90, true)`,
        [c.tenantId, service, branch],
      );
    }
    const off = await addService(c.tenantId, 'Deactivated');
    await sql(`UPDATE services SET is_active = false WHERE id = $1`, [off]);

    const withBio = await addDoctor(c.tenantId, c.main, 'Dr Bio');
    await sql(`UPDATE staff_profiles SET bio = 'Ten years' WHERE id = $1`, [
      withBio,
    ]);
    // Rostered at two branches: still one doctor.
    await sql(
      `INSERT INTO staff_schedules ("tenantId", "staffId", "branchId", day_of_week,
                                    start_time, end_time, is_active)
       VALUES ($1, $2, $3, 2, '08:00', '16:00', true)`,
      [c.tenantId, withBio, c.north],
    );
    await addDoctor(c.tenantId, c.north!, 'Dr Quiet');
    await addDoctor(c.tenantId, closed, 'Dr Closed Branch');

    await addHoliday(c.tenantId, 'Everyone', '2');
    await addHoliday(c.tenantId, 'Same day', '2', c.main);
    await addHoliday(c.tenantId, 'North', '6', c.north);
    await addHoliday(c.tenantId, 'Closed branch', '8', closed);

    const wide = await addProfile(c.tenantId, 'production');
    await linkPayer(c.tenantId, wide, 'production', 'Delta Insurer');
    await linkPayer(c.tenantId, wide, 'production', 'Delta Dropped', false);
    const gone = await addProfile(c.tenantId, 'production', closed);
    await linkPayer(c.tenantId, gone, 'production', 'Closed Branch Insurer');

    const summary = await discovery.clinicDataSummary(c.tenantId);
    expect(summary).toEqual({
      services: { total: 4, missingDescription: 3, missingPrice: 1 },
      doctors: { total: 2, missingBio: 1 },
      branches: { total: 2, missingWorkingHours: 1 },
      specialties: { total: 0 },
      insurance: { total: 1, configured: true },
      closures: { days: 2, withinDays: 30 },
      policies: {
        cancellationHours: 12,
        paymentRequired: true,
        selfCancellationEnabled: true,
        selfRescheduleEnabled: false,
        bookingConfirmation: 'AUTO',
      },
    });
    expect(summary.services.total).toBe(
      (await discovery.listTenantServices(c.tenantId)).length,
    );
    expect(summary.doctors.total).toBe(
      (await discovery.listTenantDoctors(c.tenantId)).length,
    );
    const info = await discovery.branchInfo(c.main, { tenantId: c.tenantId });
    expect(info.policies).toEqual(summary.policies);
  });

  describe('through the tool dispatcher', () => {
    const call = (c: Clinic, name: string, allowedTools?: string[]) => {
      const ctx: ToolContext = {
        tenantId: c.tenantId,
        aiConversationId: randomUUID(),
        // A signed-in turn: with no actor the dispatcher treats it as a guest.
        actorUserId: randomUUID(),
        permissions: [],
        allowedTools,
      };
      return tools.execute(ctx, { id: randomUUID(), name, arguments: '{}' });
    };

    it('get_branch_info needs no branchId when the clinic has one branch', async () => {
      await expect(call(b, AI_TOOL.GET_BRANCH_INFO)).resolves.toMatchObject({
        success: true,
        branch: { id: b.main },
      });
      await expect(call(a, AI_TOOL.GET_BRANCH_INFO)).resolves.toMatchObject({
        success: false,
      });
    });

    it('refuses a list tool the turn was not offered', async () => {
      const refused = await call(b, AI_TOOL.LIST_CLINIC_SERVICES, [
        AI_TOOL.GET_BRANCH_INFO,
      ]);
      expect(refused.success).toBe(false);
      expect(String(refused.error)).toContain('not available');
    });
  });
});
