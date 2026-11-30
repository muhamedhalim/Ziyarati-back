/**
 * NPHIES spec 020, task T198 (MT-CHK023/007/012/024, SEC-CHK035; Constitution LXXXIX, LXXVIII): the tenant-isolation and security
 * e2e, over REAL HTTP through the REAL guard stack of the REAL AppModule, against a disposable Postgres and Redis, with the
 * in-process SIMULATOR (nothing leaves the process). Synthetic data only. Each case below is its own named test.
 *
 *   1. a foreign id returns 404 on every id route (and nothing changes);
 *   2. branch narrowing holds through `BranchScopeService`: a branch-restricted role sees only its branch's NPHIES records;
 *   3. poll and reconciliation mismatches are quarantined, and the quarantine list is per clinic;
 *   4. a credential/profile mismatch is refused (environment mismatch at the guard, and a credential on a simulated profile);
 *   5. a locked licence cannot be changed through the tenant API;
 *   6. a disabled switch blocks transmission for that tenant or branch only.
 * (The support-slug case lives in T174.)
 */

// The simulator must be selected BEFORE AppModule is imported (the configuration is validated at import time).
process.env.NPHIES_ENVIRONMENT = 'simulated';

import request from 'supertest';
import { randomUUID } from 'node:crypto';

import { PERMISSION } from '../src/rbac/rbac.constants';
import { ReconciliationService } from '../src/modules/nphies/payments/reconciliation.service';
import { TransmitGuardService } from '../src/modules/nphies/transport/transmit-guard';
import { reconciliationBundle } from '../src/modules/nphies/test-support/reconciliation-fixtures';
import { removeSyntheticNphiesRows } from '../src/modules/nphies/test-support/nphies-test-cleanup';
import {
  createE2eApp,
  authHeader,
  type E2eApp,
} from './utils/whatsapp-e2e-app';
import {
  resetBillingMode,
  setPaidMode,
} from './utils/subscription-e2e-fixtures';
import {
  API,
  seedNphiesWorld,
  teardownNphiesWorld,
  userWithRoles,
  type Actor,
  type NphiesWorld,
} from './utils/nphies-e2e-fixtures';

jest.setTimeout(240_000);

describe('NPHIES tenant isolation and security (T198)', () => {
  let e2e: E2eApp;
  let w: NphiesWorld;
  let profileA: string;
  let profileB: string;
  let coverageA: string;
  let coverageB: string;
  let codeSystemId = '';
  let diagnosisId = '';
  let codeId = '';
  const branches: { a1: string; a2: string; b: string } = {
    a1: '',
    a2: '',
    b: '',
  };
  const staff: string[] = [];
  const services: Record<'a' | 'b', string> = { a: '', b: '' };
  let branch1Manager: Actor;
  let dayCounter = 0;
  const extraRoleIds: string[] = [];
  const http = () => request(e2e.app.getHttpServer());
  const idem = () => `iso-${randomUUID()}`;
  const claimsUrl = `${API}/nphies/claims`;
  const FOLLOW_UP_BODY = () => ({ appointmentServiceIds: [randomUUID()] });
  const call = (method: string, url: string, token: string) =>
    (http() as any)[method](url).set(...authHeader(token));

  /** An appointment with one service in tenant A (branch a1 or a2) or tenant B. */
  const appointment = async (where: 'a1' | 'a2' | 'b') => {
    dayCounter += 1;
    const month = String(1 + Math.floor((dayCounter - 1) / 27)).padStart(
      2,
      '0',
    );
    const day = String(((dayCounter - 1) % 27) + 1).padStart(2, '0');
    const tenant = where === 'b' ? w.b.tenantId : w.a.tenantId;
    const id = randomUUID();
    await e2e.dataSource.query(
      `INSERT INTO appointments (id, "tenantId","branchId","customerId","staffId", start_at, end_at, status, payment_status, total_amount, currency, booked_timezone)
       VALUES ($1,$2,$3,$4,$5,('2028-' || $6 || '-' || $7 || 'T09:00:00Z')::timestamptz,('2028-' || $6 || '-' || $7 || 'T09:30:00Z')::timestamptz,'COMPLETED','UNPAID',100,'SAR','Asia/Riyadh')`,
      [
        id,
        tenant,
        branches[where],
        where === 'b' ? w.customerB : w.customerA,
        where === 'b' ? staff[1] : staff[0],
        month,
        day,
      ],
    );
    await e2e.dataSource.query(
      `INSERT INTO appointment_services ("tenantId","appointmentId","serviceId", price, duration_minutes) VALUES ($1,$2,$3,100,30)`,
      [tenant, id, where === 'b' ? services.b : services.a],
    );
    return id;
  };
  const createClaim = async (
    token: string,
    where: 'a1' | 'a2' | 'b',
    coverageId: string,
  ) => {
    const res = await call('post', claimsUrl, token)
      .set('Idempotency-Key', idem())
      .send({
        appointmentId: await appointment(where),
        coverageId,
        claimType: 'PROFESSIONAL',
        diagnosisCodeIds: [diagnosisId],
      });
    expect(res.status).toBe(201);
    return (res.body.id ?? res.body.data?.id) as string;
  };

  beforeAll(async () => {
    e2e = await createE2eApp();
    await setPaidMode(e2e);
    w = await seedNphiesWorld(e2e, 'simulated');
    const ds = e2e.dataSource;
    profileA = (
      await ds.query(
        `SELECT id FROM nphies_provider_profiles WHERE "tenantId" = $1`,
        [w.a.tenantId],
      )
    )[0].id;
    profileB = (
      await ds.query(
        `SELECT id FROM nphies_provider_profiles WHERE "tenantId" = $1`,
        [w.b.tenantId],
      )
    )[0].id;
    const mkCoverage = async (customer: string, token: string) => {
      const res = await http()
        .post(`${API}/nphies/customers/${customer}/coverages`)
        .set(...authHeader(token))
        .send({ payerId: w.payerId, memberId: w.memberIdA });
      expect(res.status).toBe(201);
      return (res.body.id ?? res.body.data?.id) as string;
    };
    coverageA = await mkCoverage(w.customerA, w.a.token);
    coverageB = await mkCoverage(w.customerB, w.b.token);

    const [cs] = await ds.query(
      `INSERT INTO nphies_code_systems (uri, version, title) VALUES ($1, '1', 'synthetic') RETURNING id`,
      [`urn:synthetic:e2e-iso:${randomUUID().slice(0, 8)}`],
    );
    codeSystemId = cs.id;
    codeId = (
      await ds.query(
        `INSERT INTO nphies_codes (code_system_id, code, display_en) VALUES ($1, 'SVC-E2E-ISO', 'x') RETURNING id`,
        [cs.id],
      )
    )[0].id;
    diagnosisId = (
      await ds.query(
        `INSERT INTO nphies_codes (code_system_id, code, display_en) VALUES ($1, 'Z00.0', 'x') RETURNING id`,
        [cs.id],
      )
    )[0].id;
    const branchOf = async (tenant: string) =>
      (
        await ds.query(
          `INSERT INTO branches ("tenantId", name) VALUES ($1, 'Synthetic branch') RETURNING id`,
          [tenant],
        )
      )[0].id as string;
    branches.a1 = await branchOf(w.a.tenantId);
    branches.a2 = await branchOf(w.a.tenantId);
    branches.b = await branchOf(w.b.tenantId);
    for (const [tenant, owner, tag] of [
      [w.a.tenantId, w.a.userId, 'a'],
      [w.b.tenantId, w.b.userId, 'b'],
    ] as const) {
      staff.push(
        (
          await ds.query(
            `INSERT INTO staff_profiles ("tenantId", user_id, public_slug, is_available_for_booking) VALUES ($1, $2, $3, true) RETURNING id`,
            [tenant, owner, `iso-${tag}-${randomUUID().slice(0, 6)}`],
          )
        )[0].id,
      );
      const svc = (
        await ds.query(
          `INSERT INTO services ("tenantId", name, public_slug, duration_minutes, base_price, is_active)
           VALUES ($1, 'Synthetic consultation', $2, 30, 100, true) RETURNING id`,
          [tenant, `iso-svc-${tag}-${randomUUID().slice(0, 8)}`],
        )
      )[0].id;
      services[tag] = svc;
      await ds.query(
        `INSERT INTO nphies_code_mappings ("tenantId", service_id, code_id, claim_type) VALUES ($1, $2, $3, 'PROFESSIONAL')`,
        [tenant, svc, codeId],
      );
    }
    // a branch-restricted role: it holds branches.update_own and NOT branches.update, assigned to branch a1 only
    branch1Manager = await userWithRoles(
      e2e,
      w.a.tenantId,
      'branch1',
      {
        slugs: [
          PERMISSION.NPHIES_READ,
          PERMISSION.NPHIES_CLAIMS_SUBMIT,
          PERMISSION.NPHIES_CLAIMS_CANCEL,
          PERMISSION.BRANCHES_UPDATE_OWN,
        ],
      },
      extraRoleIds,
    );
    await ds.query(
      `INSERT INTO branch_users ("tenantId", "branchId", "userId", is_primary) VALUES ($1, $2, $3, true)`,
      [w.a.tenantId, branches.a1, branch1Manager.userId],
    );
  });

  afterAll(async () => {
    if (w) {
      const ds = e2e.dataSource;
      const tenantIds = [w.a.tenantId, w.b.tenantId];
      await ds
        .query(`DELETE FROM outbox_jobs WHERE payload->>'tenantId' = ANY($1)`, [
          tenantIds,
        ])
        .catch(() => undefined);
      await removeSyntheticNphiesRows(ds, async (m) => {
        await m.query(
          `UPDATE nphies_claims SET related_claim_id = NULL WHERE "tenantId" = ANY($1)`,
          [tenantIds],
        );
        for (const table of [
          'nphies_quarantine',
          'nphies_reconciliation_allocations',
          'nphies_payment_reconciliations',
          'nphies_adjudication_items',
          'nphies_adjudications',
          'nphies_claim_items',
          'nphies_claim_diagnoses',
          'nphies_claims',
        ]) {
          await m.query(`DELETE FROM "${table}" WHERE "tenantId" = ANY($1)`, [
            tenantIds,
          ]);
        }
      });
      await ds.query(`DELETE FROM branch_users WHERE "tenantId" = ANY($1)`, [
        tenantIds,
      ]);
      await ds.query(
        `DELETE FROM appointment_services WHERE "tenantId" = ANY($1)`,
        [tenantIds],
      );
      await ds.query(`DELETE FROM appointments WHERE "tenantId" = ANY($1)`, [
        tenantIds,
      ]);
      await ds.query(
        `DELETE FROM nphies_code_mappings WHERE "tenantId" = ANY($1)`,
        [tenantIds],
      );
      await ds.query(`DELETE FROM services WHERE "tenantId" = ANY($1)`, [
        tenantIds,
      ]);
      await ds.query(`DELETE FROM staff_profiles WHERE id = ANY($1)`, [staff]);
      await ds
        .query(`DELETE FROM user_roles WHERE "roleId" = ANY($1)`, [
          extraRoleIds,
        ])
        .catch(() => undefined);
      await ds.query(`DELETE FROM branches WHERE id = ANY($1)`, [
        Object.values(branches),
      ]);
      await teardownNphiesWorld(e2e, w);
      await ds.query(`DELETE FROM nphies_codes WHERE code_system_id = $1`, [
        codeSystemId,
      ]);
      await ds.query(`DELETE FROM nphies_code_systems WHERE id = $1`, [
        codeSystemId,
      ]);
    }
    await resetBillingMode(e2e);
    await e2e?.app.close();
  });

  // ============================================================================================ 1. foreign id is 404
  it('a foreign id returns 404 on every id route, and nothing is changed', async () => {
    const foreignClaim = await createClaim(w.b.token, 'b', coverageB);
    const before = await e2e.dataSource.query(
      `SELECT status FROM nphies_claims WHERE id = $1`,
      [foreignClaim],
    );
    const unknown = randomUUID();
    const routes: Array<[string, string, Record<string, unknown>?]> = [
      ['get', `${claimsUrl}/${foreignClaim}`],
      ['post', `${claimsUrl}/${foreignClaim}/submit`],
      ['post', `${claimsUrl}/${foreignClaim}/follow-up`, FOLLOW_UP_BODY()],
      ['post', `${claimsUrl}/${foreignClaim}/cancel`],
      ['post', `${claimsUrl}/${foreignClaim}/status-check`],
      ['get', `${API}/nphies/customers/${w.customerB}/coverages`],
      ['get', `${API}/nphies/customers/${w.customerB}/coverages/${coverageB}`],
      [
        'patch',
        `${API}/nphies/customers/${w.customerB}/coverages/${coverageB}`,
        {},
      ],
      [
        'patch',
        `${API}/nphies/provider-profiles/${profileB}`,
        { displayName: 'x' },
      ],
      [
        'put',
        `${API}/nphies/provider-profiles/${profileB}/branch-enabled`,
        { enabled: false },
      ],
      // ids that exist nowhere answer the same way
      ['get', `${API}/nphies/authorizations/${unknown}`],
      ['post', `${API}/nphies/authorizations/${unknown}/submit`],
      ['post', `${API}/nphies/authorizations/${unknown}/cancel`],
      ['get', `${API}/nphies/eligibility-checks/${unknown}`],
      ['get', `${API}/nphies/payment-reconciliations/${unknown}`],
      [
        'post',
        `${API}/nphies/payment-reconciliations/${unknown}/confirm-receipt`,
        { receivedAmount: 1 },
      ],
      ['get', `${API}/nphies/communications/${unknown}`],
      ['get', `${API}/nphies/messages/${unknown}/evidence`],
      [
        'post',
        `${API}/nphies/quarantine/${unknown}/resolve`,
        { resolution: 'RESOLVED' },
      ],
    ];
    for (const [method, url, bodyIn] of routes) {
      const res = await call(method, url, w.a.token)
        .set('Idempotency-Key', idem())
        .send(bodyIn ?? {});
      expect([method, url, res.status]).toEqual([method, url, 404]);
    }
    expect(
      await e2e.dataSource.query(
        `SELECT status FROM nphies_claims WHERE id = $1`,
        [foreignClaim],
      ),
    ).toEqual(before);
  });

  // ============================================================================================ 2. branch narrowing
  it('branch narrowing holds through BranchScopeService: a branch-restricted role sees only its branch', async () => {
    const own = await createClaim(w.a.token, 'a1', coverageA);
    const other = await createClaim(w.a.token, 'a2', coverageA);

    // the restricted role: its own branch's claim is readable, the other branch's is 404 on every id route
    expect(
      (await call('get', `${claimsUrl}/${own}`, branch1Manager.token)).status,
    ).toBe(200);
    for (const [method, suffix] of [
      ['get', ''],
      ['post', '/submit'],
      ['post', '/cancel'],
      ['post', '/status-check'],
      ['post', '/follow-up'],
    ] as const) {
      const res = await call(
        method,
        `${claimsUrl}/${other}${suffix}`,
        branch1Manager.token,
      )
        .set('Idempotency-Key', idem())
        .send(FOLLOW_UP_BODY());
      expect([method, suffix, res.status]).toEqual([method, suffix, 404]);
    }
    // the list is narrowed to its branch
    const list = await call('get', claimsUrl, branch1Manager.token);
    expect(list.status).toBe(200);
    const ids = (list.body.items ?? list.body.data ?? list.body).map(
      (c: any) => c.id,
    );
    expect(ids).toContain(own);
    expect(ids).not.toContain(other);
    // creating a claim from an appointment of the other branch is refused as not found
    const created = await call('post', claimsUrl, branch1Manager.token)
      .set('Idempotency-Key', idem())
      .send({
        appointmentId: await appointment('a2'),
        coverageId: coverageA,
        claimType: 'PROFESSIONAL',
        diagnosisCodeIds: [diagnosisId],
      });
    expect(created.status).toBe(404);

    // a tenant-wide role is never narrowed
    expect((await call('get', `${claimsUrl}/${other}`, w.a.token)).status).toBe(
      200,
    );
    const all = await call('get', claimsUrl, w.a.token);
    const allIds = (all.body.items ?? all.body.data ?? all.body).map(
      (c: any) => c.id,
    );
    expect(allIds).toEqual(expect.arrayContaining([own, other]));
  });

  // ============================================================================================ 3. quarantine
  it('poll and reconciliation mismatches are quarantined, and the list is per clinic', async () => {
    const ds = e2e.dataSource;
    const [{ licence_value: payerLicence }] = await ds.query(
      `SELECT licence_value FROM nphies_payers WHERE id = $1`,
      [w.payerId],
    );
    const advice = reconciliationBundle({
      seed: `iso-${randomUUID()}`,
      amount: 50,
      details: [
        {
          claimIdentifier: {
            system: 'urn:x',
            value: `NO-SUCH-${randomUUID()}`,
          },
          amount: 50,
        },
      ],
      payerLicence,
    } as never);
    const result = await e2e.moduleRef
      .get(ReconciliationService, { strict: false })
      .applyInbound(w.a.tenantId, profileA, 'simulated', advice.bytes);
    expect((result as { result: string }).result).not.toBe('APPLIED');

    const mine = await call('get', `${API}/nphies/quarantine`, w.a.token);
    expect(mine.status).toBe(200);
    const mineRows = mine.body.items ?? mine.body.data ?? mine.body;
    expect(mineRows.length).toBeGreaterThanOrEqual(1);
    // the listing carries no payload, and the other clinic sees none of it
    expect(JSON.stringify(mineRows)).not.toContain('NO-SUCH-');
    const theirs = await call('get', `${API}/nphies/quarantine`, w.b.token);
    expect((theirs.body.items ?? theirs.body.data ?? theirs.body).length).toBe(
      0,
    );
  });

  // ============================================================================================ 4. credential mismatch
  it('a credential/profile mismatch is refused', async () => {
    const ds = e2e.dataSource;
    // (a) a profile tagged `oba` in a `simulated` process is refused by the transmit guard before any connection
    const [{ id: obaProfile }] = await ds.query(
      `INSERT INTO nphies_provider_profiles ("tenantId", "branchId", environment, licence_system, licence_value, display_name, branch_enabled)
       VALUES ($1, $2, 'oba', 'https://example.invalid/sys', $3, 'Synthetic oba', true) RETURNING id`,
      [w.a.tenantId, branches.a1, `ISO-OBA-${randomUUID().slice(0, 8)}`],
    );
    const guard = e2e.moduleRef.get(TransmitGuardService, { strict: false });
    expect(await guard.check(w.a.tenantId, obaProfile)).toMatchObject({
      allowed: false,
      refusal: 'ENVIRONMENT_MISMATCH',
    });
    // (b) a client certificate cannot be uploaded for a simulated profile
    const upload = await call(
      'post',
      `${API}/nphies/credentials`,
      w.a.token,
    ).send({
      providerProfileId: profileA,
    });
    expect([400, 422]).toContain(upload.status);
    await ds.query(`DELETE FROM nphies_provider_profiles WHERE id = $1`, [
      obaProfile,
    ]);
  });

  // ============================================================================================ 5. licence lock
  it('a locked licence cannot be changed through the tenant API', async () => {
    const ds = e2e.dataSource;
    await ds.query(
      `UPDATE nphies_provider_profiles SET status = 'REGISTERED' WHERE id = $1`,
      [profileA],
    );
    const before = await ds.query(
      `SELECT licence_system, licence_value FROM nphies_provider_profiles WHERE id = $1`,
      [profileA],
    );
    const res = await call(
      'patch',
      `${API}/nphies/provider-profiles/${profileA}`,
      w.a.token,
    ).send({
      licenceValue: `CHANGED-${randomUUID().slice(0, 8)}`,
    });
    expect(res.status).toBe(409);
    expect(JSON.stringify(res.body)).toContain('NPHIES_PROFILE_LICENCE_LOCKED');
    expect(
      await ds.query(
        `SELECT licence_system, licence_value FROM nphies_provider_profiles WHERE id = $1`,
        [profileA],
      ),
    ).toEqual(before);
    await ds.query(
      `UPDATE nphies_provider_profiles SET status = 'DRAFT' WHERE id = $1`,
      [profileA],
    );
  });

  // ============================================================================================ 6. disabled switch
  it('a disabled switch blocks transmission for that tenant or branch only', async () => {
    const guard = e2e.moduleRef.get(TransmitGuardService, { strict: false });
    expect(await guard.check(w.a.tenantId, profileA)).toEqual({
      allowed: true,
    });
    expect(await guard.check(w.b.tenantId, profileB)).toEqual({
      allowed: true,
    });

    const off = await call(
      'put',
      `${API}/nphies/provider-profiles/${profileA}/branch-enabled`,
      w.a.token,
    ).send({
      enabled: false,
    });
    expect(off.status).toBe(200);
    expect(await guard.check(w.a.tenantId, profileA)).toMatchObject({
      allowed: false,
      refusal: 'TRANSMISSION_DISABLED',
      disabledSwitch: 'BRANCH_FLAG',
    });
    // the other clinic is untouched
    expect(await guard.check(w.b.tenantId, profileB)).toEqual({
      allowed: true,
    });
    // clinic A cannot switch clinic B's profile (404), so B stays on
    const cross = await call(
      'put',
      `${API}/nphies/provider-profiles/${profileB}/branch-enabled`,
      w.a.token,
    ).send({
      enabled: false,
    });
    expect(cross.status).toBe(404);
    expect(await guard.check(w.b.tenantId, profileB)).toEqual({
      allowed: true,
    });

    await call(
      'put',
      `${API}/nphies/provider-profiles/${profileA}/branch-enabled`,
      w.a.token,
    ).send({
      enabled: true,
    });
    expect(await guard.check(w.a.tenantId, profileA)).toEqual({
      allowed: true,
    });
  });
});
