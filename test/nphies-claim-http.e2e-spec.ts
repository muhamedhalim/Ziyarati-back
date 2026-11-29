/**
 * NPHIES spec 020, Phase 5 (T121, T126, T128): the claim controller over REAL HTTP, through the REAL guard stack
 * (JwtAuthGuard, ActiveTenantGuard, PermissionsGuard, SubscriptionAccessGuard, FeatureGuard) of the REAL AppModule,
 * against disposable Postgres and Redis, with the in-process SIMULATOR (nothing leaves the process).
 *
 *   1. unauthenticated and invalid tokens are 401;
 *   2. `nphies.claims.submit` (create, submit, follow-up), `nphies.claims.cancel` (cancel) and `nphies.read` (reads) are
 *      enforced, and a clinic without the feature is 403;
 *   3. another clinic's claim, appointment and coverage are 404 and nothing is changed;
 *   4. `tenantId`, `status`, `environment`, a patient share, an attestation or any server-owned field cannot be supplied;
 *   5. the flow: 201 draft, idempotency, 202 submit, the worker mirror, the large-claim pending state, no identity number
 *      or member id in any response, and an unknown outcome blocks follow-up and cancel with 409.
 */

// The simulator must be selected BEFORE AppModule is imported (the configuration is validated at import time).
process.env.NPHIES_ENVIRONMENT = 'simulated';

import request from 'supertest';
import { randomUUID } from 'node:crypto';

import { ClaimService } from '../src/modules/nphies/claims/claim.service';
import { NphiesGatewayFactory } from '../src/modules/nphies/transport/nphies-gateway.factory';
import { NphiesTransmitService } from '../src/modules/nphies/messaging/nphies-transmit.service';
import { deterministicGuid } from '../src/modules/nphies/messaging/nphies-ledger.service';
import { SimulatedNphiesGateway } from '../src/modules/nphies/transport/simulated-nphies.gateway';
import { removeSyntheticNphiesRows } from '../src/modules/nphies/test-support/nphies-test-cleanup';
import { PERMISSION } from '../src/rbac/rbac.constants';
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
  mintToken,
  seedNphiesWorld,
  teardownNphiesWorld,
  userWithRoles,
  type Actor,
  type NphiesWorld,
} from './utils/nphies-e2e-fixtures';

jest.setTimeout(180_000);

describe('NPHIES claims over HTTP (real guards, simulator, disposable DB)', () => {
  let e2e: E2eApp;
  let w: NphiesWorld;
  let gateway: SimulatedNphiesGateway;
  let coverageA: string;
  let coverageB: string;
  let submitOnly: Actor;
  const extraRoleIds: string[] = [];
  const created = {
    codeSystemId: '',
    branches: [] as string[],
    staff: [] as string[],
  };
  let codeIdA: string;
  let diagnosisId: string;
  let serviceA: string;
  let serviceB: string;
  let branchA: string;
  let branchB: string;
  let staffA: string;
  let staffB: string;
  let dayCounter = 0;
  const http = () => request(e2e.app.getHttpServer());
  const idem = () => `e2e-${randomUUID()}`;
  const base = `${API}/nphies/claims`;

  /** An appointment of `n` services in tenant A (or B). */
  const appointment = async (tenant: 'a' | 'b' = 'a', n = 1) => {
    dayCounter += 1;
    const month = String(1 + Math.floor((dayCounter - 1) / 27)).padStart(
      2,
      '0',
    );
    const day = String(((dayCounter - 1) % 27) + 1).padStart(2, '0');
    const t = tenant === 'a' ? w.a.tenantId : w.b.tenantId;
    const id = randomUUID();
    await e2e.dataSource.query(
      `INSERT INTO appointments (id, "tenantId","branchId","customerId","staffId", start_at, end_at, status, payment_status, total_amount, currency, booked_timezone)
       VALUES ($1,$2,$3,$4,$5,('2028-' || $6 || '-' || $7 || 'T09:00:00Z')::timestamptz,('2028-' || $6 || '-' || $7 || 'T09:30:00Z')::timestamptz,'COMPLETED','UNPAID',$8,'SAR','Asia/Riyadh')`,
      [
        id,
        t,
        tenant === 'a' ? branchA : branchB,
        tenant === 'a' ? w.customerA : w.customerB,
        tenant === 'a' ? staffA : staffB,
        month,
        day,
        100 * n,
      ],
    );
    const lines: string[] = [];
    for (let i = 0; i < n; i++) {
      const [r] = await e2e.dataSource.query(
        `INSERT INTO appointment_services ("tenantId","appointmentId","serviceId", price, duration_minutes) VALUES ($1,$2,$3,100,30) RETURNING id`,
        [t, id, tenant === 'a' ? serviceA : serviceB],
      );
      lines.push(r.id);
    }
    return { id, lines };
  };
  const body = (appointmentId: string, over: Record<string, unknown> = {}) => ({
    appointmentId,
    coverageId: coverageA,
    claimType: 'PROFESSIONAL',
    diagnosisCodeIds: [diagnosisId],
    ...over,
  });
  const create = async (
    token = w.a.token,
    over: Record<string, unknown> = {},
    key = idem(),
    appointmentId?: string,
  ) =>
    http()
      .post(base)
      .set(...authHeader(token))
      .set('Idempotency-Key', key)
      .send(body(appointmentId ?? (await appointment()).id, over));

  const runWorker = async (tenantId: string, claimId: string) => {
    const [{ outbound_message_id: messageId }] = await e2e.dataSource.query(
      `SELECT outbound_message_id FROM nphies_claims WHERE id = $1`,
      [claimId],
    );
    await e2e.dataSource.query(
      `UPDATE nphies_messages SET next_attempt_at = now() - interval '1 minute' WHERE id = $1 AND state = 'OUTCOME_UNKNOWN'`,
      [messageId],
    );
    const out = await e2e.moduleRef
      .get(NphiesTransmitService, { strict: false })
      .transmit(tenantId, messageId);
    await e2e.moduleRef
      .get(ClaimService, { strict: false })
      .applyOutcomeForMessage(tenantId, messageId);
    return out;
  };
  const scenarioFor = (tenantId: string, claimId: string, s: any) =>
    gateway.setScenario(
      deterministicGuid(tenantId, `claim:${claimId}:bundle`),
      s,
    );

  beforeAll(async () => {
    e2e = await createE2eApp();
    await setPaidMode(e2e);
    w = await seedNphiesWorld(e2e, 'simulated');
    gateway = e2e.moduleRef
      .get(NphiesGatewayFactory, { strict: false })
      .resolve() as SimulatedNphiesGateway;
    submitOnly = await userWithRoles(
      e2e,
      w.a.tenantId,
      'submit',
      { slugs: [PERMISSION.NPHIES_READ, PERMISSION.NPHIES_CLAIMS_SUBMIT] },
      extraRoleIds,
    );
    const mk = async (customer: string, token: string) => {
      const res = await request(e2e.app.getHttpServer())
        .post(`${API}/nphies/customers/${customer}/coverages`)
        .set(...authHeader(token))
        .send({ payerId: w.payerId, memberId: w.memberIdA });
      expect(res.status).toBe(201);
      return (res.body.id ?? res.body.data?.id) as string;
    };
    coverageA = await mk(w.customerA, w.a.token);
    coverageB = await mk(w.customerB, w.b.token);

    const ds = e2e.dataSource;
    const [cs] = await ds.query(
      `INSERT INTO nphies_code_systems (uri, version, title) VALUES ($1, '1', 'synthetic') RETURNING id`,
      [`urn:synthetic:e2e-claim:${randomUUID().slice(0, 8)}`],
    );
    created.codeSystemId = cs.id;
    const [code] = await ds.query(
      `INSERT INTO nphies_codes (code_system_id, code, display_en) VALUES ($1, 'SVC-E2E-CL', 'x') RETURNING id`,
      [cs.id],
    );
    codeIdA = code.id;
    const [dx] = await ds.query(
      `INSERT INTO nphies_codes (code_system_id, code, display_en) VALUES ($1, 'Z00.0', 'x') RETURNING id`,
      [cs.id],
    );
    diagnosisId = dx.id;
    for (const [tenant, owner, tag] of [
      [w.a.tenantId, w.a.userId, 'a'],
      [w.b.tenantId, w.b.userId, 'b'],
    ] as const) {
      const [branch] = await ds.query(
        `INSERT INTO branches ("tenantId", name) VALUES ($1, 'Synthetic branch') RETURNING id`,
        [tenant],
      );
      const [staff] = await ds.query(
        `INSERT INTO staff_profiles ("tenantId", user_id, public_slug, is_available_for_booking) VALUES ($1, $2, $3, true) RETURNING id`,
        [tenant, owner, `cl-e2e-${tag}-${randomUUID().slice(0, 6)}`],
      );
      const [service] = await ds.query(
        `INSERT INTO services ("tenantId", name, public_slug, duration_minutes, base_price, is_active)
         VALUES ($1, 'Synthetic consultation', $2, 30, 100, true) RETURNING id`,
        [tenant, `cl-e2e-svc-${tag}-${randomUUID().slice(0, 8)}`],
      );
      await ds.query(
        `INSERT INTO nphies_code_mappings ("tenantId", service_id, code_id, claim_type) VALUES ($1, $2, $3, 'PROFESSIONAL')`,
        [tenant, service.id, codeIdA],
      );
      created.branches.push(branch.id);
      created.staff.push(staff.id);
      if (tag === 'a') {
        branchA = branch.id;
        staffA = staff.id;
        serviceA = service.id;
      } else {
        branchB = branch.id;
        staffB = staff.id;
        serviceB = service.id;
      }
    }
  });

  afterAll(async () => {
    if (w) {
      const ds = e2e.dataSource;
      const tenantIds = [w.a.tenantId, w.b.tenantId];
      // the claims are immutable: they go first, through the guard switch, then the appointment world
      await removeSyntheticNphiesRows(ds, async (m) => {
        await m.query(
          `UPDATE nphies_claims SET related_claim_id = NULL WHERE "tenantId" = ANY($1)`,
          [tenantIds],
        );
        for (const table of [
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
      await ds.query(
        `DELETE FROM appointment_services WHERE "tenantId" = ANY($1)`,
        [tenantIds],
      );
      await ds.query(`DELETE FROM appointments WHERE "tenantId" = ANY($1)`, [
        tenantIds,
      ]);
      await ds.query(`DELETE FROM services WHERE "tenantId" = ANY($1)`, [
        tenantIds,
      ]);
      await ds.query(`DELETE FROM staff_profiles WHERE id = ANY($1)`, [
        created.staff,
      ]);
      await ds.query(`DELETE FROM branches WHERE id = ANY($1)`, [
        created.branches,
      ]);
      await teardownNphiesWorld(e2e, w);
      await ds.query(`DELETE FROM nphies_codes WHERE code_system_id = $1`, [
        created.codeSystemId,
      ]);
      await ds.query(`DELETE FROM nphies_code_systems WHERE id = $1`, [
        created.codeSystemId,
      ]);
    }
    await resetBillingMode(e2e);
    await e2e.app.close();
  });
  beforeEach(() => gateway.reset());

  // ===================================================================== 1. 401
  describe('authentication', () => {
    it('no token, a garbage token and a token signed with another secret are 401 on every route', async () => {
      const forged = await mintToken(
        e2e,
        w.a.userId,
        w.a.tenantId,
        '15m',
        'not-the-secret',
      );
      const id = randomUUID();
      const calls: Array<() => request.Test> = [
        () => http().post(base).send({}),
        () => http().post(`${base}/${id}/submit`),
        () => http().post(`${base}/${id}/follow-up`).send({}),
        () => http().post(`${base}/${id}/cancel`),
        () => http().get(base),
        () => http().get(`${base}/${id}`),
      ];
      for (const call of calls) {
        expect((await call()).status).toBe(401);
        expect(
          (await call().set('Authorization', 'Bearer garbage')).status,
        ).toBe(401);
        expect((await call().set(...authHeader(forged))).status).toBe(401);
      }
    });
  });

  // ===================================================================== 2. 403
  describe('authorization: the permission and the feature are enforced on every route', () => {
    let claimA: string;
    beforeAll(async () => {
      const res = await create();
      expect(res.status).toBe(201);
      claimA = res.body.id;
    });
    const routes = (id: string) => [
      {
        name: 'POST create',
        needs: 'submit',
        call: async (t: string) => create(t),
      },
      {
        name: 'POST submit',
        needs: 'submit',
        call: async (t: string) =>
          http()
            .post(`${base}/${id}/submit`)
            .set(...authHeader(t)),
      },
      {
        name: 'POST follow-up',
        needs: 'submit',
        call: async (t: string) =>
          http()
            .post(`${base}/${id}/follow-up`)
            .set(...authHeader(t))
            .set('Idempotency-Key', idem())
            .send({ appointmentServiceIds: [randomUUID()] }),
      },
      {
        name: 'POST cancel',
        needs: 'cancel',
        call: async (t: string) =>
          http()
            .post(`${base}/${id}/cancel`)
            .set(...authHeader(t))
            .set('Idempotency-Key', idem()),
      },
      {
        name: 'GET list',
        needs: 'read',
        call: async (t: string) =>
          http()
            .get(base)
            .set(...authHeader(t)),
      },
      {
        name: 'GET one',
        needs: 'read',
        call: async (t: string) =>
          http()
            .get(`${base}/${id}`)
            .set(...authHeader(t)),
      },
    ];

    it('a caller with no nphies.* slug is 403 on all six routes', async () => {
      for (const r of routes(claimA))
        expect([r.name, (await r.call(w.noNphies.token)).status]).toEqual([
          r.name,
          403,
        ]);
    });

    it('nphies.read alone reads and cannot write; the receptionist can neither write nor read claims', async () => {
      for (const r of routes(claimA)) {
        const status = (await r.call(w.readOnly.token)).status;
        expect([r.name, status === 403 ? 403 : 'allowed']).toEqual([
          r.name,
          r.needs === 'read' ? 'allowed' : 403,
        ]);
        expect([r.name, (await r.call(w.receptionist.token)).status]).toEqual([
          r.name,
          403,
        ]);
      }
    });

    it('nphies.claims.submit does not include cancelling: submit-only is 403 on cancel and allowed elsewhere', async () => {
      for (const r of routes(claimA)) {
        const status = (await r.call(submitOnly.token)).status;
        expect([r.name, status === 403 ? 403 : 'allowed']).toEqual([
          r.name,
          r.needs === 'cancel' ? 403 : 'allowed',
        ]);
      }
    });

    it('the owner passes every guard', async () => {
      for (const r of routes(claimA)) {
        const status = (await r.call(w.a.token)).status;
        expect([
          r.name,
          [200, 201, 202, 400, 404, 409].includes(status),
        ]).toEqual([r.name, true]);
        expect(status).not.toBe(401);
        expect(status).not.toBe(403);
      }
    });

    it('a clinic WITHOUT the nphies feature is 403 on every route even for its owner', async () => {
      for (const r of routes(claimA))
        expect([r.name, (await r.call(w.c.token)).status]).toEqual([
          r.name,
          403,
        ]);
    });
  });

  // ===================================================================== 3. cross tenant
  describe('tenant isolation: another clinic is 404, never 200 and never 403, and nothing changes', () => {
    it("clinic B's owner cannot read, submit, follow up, cancel or create against clinic A's rows", async () => {
      const made = await create();
      const id = made.body.id;
      const snapshot = async () =>
        JSON.stringify(
          await e2e.dataSource.query(
            `SELECT id, status FROM nphies_claims WHERE "tenantId" = $1 ORDER BY id`,
            [w.a.tenantId],
          ),
        );
      const before = await snapshot();
      const b = w.b.token;
      const apptA = await appointment('a');
      const attempts: Array<[string, request.Test]> = [
        [
          'read',
          http()
            .get(`${base}/${id}`)
            .set(...authHeader(b)),
        ],
        [
          'submit',
          http()
            .post(`${base}/${id}/submit`)
            .set(...authHeader(b)),
        ],
        [
          'follow-up',
          http()
            .post(`${base}/${id}/follow-up`)
            .set(...authHeader(b))
            .set('Idempotency-Key', idem())
            .send({ appointmentServiceIds: [randomUUID()] }),
        ],
        [
          'cancel',
          http()
            .post(`${base}/${id}/cancel`)
            .set(...authHeader(b))
            .set('Idempotency-Key', idem()),
        ],
        [
          'create against a foreign appointment',
          http()
            .post(base)
            .set(...authHeader(b))
            .set('Idempotency-Key', idem())
            .send(body(apptA.id, { coverageId: coverageB })),
        ],
      ];
      for (const [label, call] of attempts) {
        const res = await call;
        expect([label, res.status]).toEqual([label, 404]);
        expect(JSON.stringify(res.body)).not.toContain(w.identityA);
        expect(JSON.stringify(res.body)).not.toContain(w.memberIdA);
      }
      // B's appointment with A's coverage is a 404 too
      const apptB = await appointment('b');
      const crossCoverage = await http()
        .post(base)
        .set(...authHeader(b))
        .set('Idempotency-Key', idem())
        .send(body(apptB.id, { coverageId: coverageA }));
      expect(crossCoverage.status).toBe(404);
      expect(await snapshot()).toBe(before);
      const listB = await http()
        .get(base)
        .set(...authHeader(b));
      expect(listB.status).toBe(200);
      expect(JSON.stringify(listB.body)).not.toContain(id);
    });

    it('a malformed id is rejected before any lookup (400), never reaching the database', async () => {
      const res = await http()
        .get(`${base}/not-a-uuid`)
        .set(...authHeader(w.a.token));
      expect(res.status).toBe(400);
    });
  });

  // ===================================================================== 4. server-owned fields
  describe('server-owned fields cannot be supplied', () => {
    it('tenantId, status, environment, amounts, a patient share or an attestation in a body is a 400 and creates nothing', async () => {
      const count = async () =>
        Number(
          (
            await e2e.dataSource.query(
              `SELECT count(*)::int n FROM nphies_claims WHERE "tenantId" IN ($1, $2)`,
              [w.a.tenantId, w.b.tenantId],
            )
          )[0].n,
        );
      const before = await count();
      const appt = await appointment();
      for (const field of [
        'tenantId',
        'status',
        'environment',
        'preAuthRefs',
        'outboundMessageId',
        'totalNet',
        'items',
        'amount',
        'patientShare',
        'patientShareCollected',
        'attestation',
        'copay',
        'episodeIdentifier',
        'relatedClaimId',
        'nullify',
        'newborn',
        'referral',
      ]) {
        const res = await create(w.a.token, { [field]: 'x' }, idem(), appt.id);
        expect([field, res.status]).toEqual([field, 400]);
      }
      const followUp = await http()
        .post(`${base}/${randomUUID()}/follow-up`)
        .set(...authHeader(w.a.token))
        .set('Idempotency-Key', idem())
        .send({
          appointmentServiceIds: [randomUUID()],
          patientShare: 10,
        });
      expect(followUp.status).toBe(400);
      expect(
        (
          await http()
            .get(`${base}?tenantId=${w.b.tenantId}`)
            .set(...authHeader(w.a.token))
        ).status,
      ).toBe(400);
      const headerHijack = await http()
        .get(base)
        .set(...authHeader(w.a.token))
        .set('X-Tenant-Id', w.b.tenantId);
      expect(headerHijack.status).toBe(200);
      expect(JSON.stringify(headerHijack.body)).not.toContain(w.b.tenantId);
      expect(await count()).toBe(before);
    });

    it('an emergency body carries no coded emergency field (T134) and a bad emergency time is a 400', async () => {
      const appt = await appointment();
      const ok = {
        encounterStart: '2028-06-01T10:15+03:00',
        triageDate: '2028-06-01T10:20+03:00',
        emergencyServiceStart: '2028-06-01T10:30+03:00',
      };
      expect(
        (
          await create(
            w.a.token,
            { emergency: { ...ok, triageCategory: 'x' } },
            idem(),
            appt.id,
          )
        ).status,
      ).toBe(400);
      expect(
        (
          await create(
            w.a.token,
            { emergency: { ...ok, triageDate: '2028-06-01' } },
            idem(),
            appt.id,
          )
        ).status,
      ).toBe(400);
    });
  });

  // ===================================================================== 5. flow
  describe('the flow', () => {
    it('create is 201 and idempotent; an excluded claim type, a missing key and a bad body are 400', async () => {
      const appt = await appointment();
      const key = idem();
      const first = await create(w.a.token, {}, key, appt.id);
      const again = await create(w.a.token, {}, key, appt.id);
      expect(first.status).toBe(201);
      expect(again.body.id).toBe(first.body.id);
      expect(first.body).toMatchObject({
        status: 'DRAFT',
        claimType: 'PROFESSIONAL',
        totalNet: 100,
        environment: 'simulated',
      });
      for (const claimType of ['INSTITUTIONAL', 'PHARMACY']) {
        expect((await create(w.a.token, { claimType })).status).toBe(400);
      }
      expect(
        (
          await http()
            .post(base)
            .set(...authHeader(w.a.token))
            .send(body((await appointment()).id))
        ).status,
      ).toBe(400);
      expect((await create(w.a.token, { appointmentId: 'nope' })).status).toBe(
        400,
      );
      expect(
        (await create(w.a.token, { appointmentServiceIds: [] })).status,
      ).toBe(400);
    });

    it('submit is 202 and idempotent; the worker mirror shows "pending at payer", never approved; no identity number or member id is echoed', async () => {
      const made = await create();
      scenarioFor(w.a.tenantId, made.body.id, 'queued');
      const submit = await http()
        .post(`${base}/${made.body.id}/submit`)
        .set(...authHeader(w.a.token));
      expect(submit.status).toBe(202);
      expect(submit.body.status).toBe('SUBMITTED');
      const again = await http()
        .post(`${base}/${made.body.id}/submit`)
        .set(...authHeader(w.a.token));
      expect(again.status).toBe(202);
      expect(
        await e2e.dataSource.query(
          `SELECT 1 FROM nphies_messages WHERE "tenantId" = $1 AND event_code = 'claim-request' AND focal_identifier_value = $2`,
          [w.a.tenantId, submit.body.identifierValue],
        ),
      ).toHaveLength(1);
      expect(await runWorker(w.a.tenantId, made.body.id)).toEqual({
        result: 'SENT',
        state: 'DELIVERED',
      });
      const read = await http()
        .get(`${base}/${made.body.id}`)
        .set(...authHeader(w.a.token));
      expect(read.status).toBe(200);
      expect(read.body).toMatchObject({
        status: 'PENDING_AT_PAYER',
        displayState: 'PENDING_AT_PAYER',
        decision: null,
        largeClaim: false,
        messageState: 'DELIVERED',
      });
      for (const res of [made, submit, again, read]) {
        const text = JSON.stringify(res.body);
        expect(text).not.toContain(w.identityA);
        expect(text).not.toContain(w.memberIdA);
      }
      const list = await http()
        .get(`${base}?status=PENDING_AT_PAYER`)
        .set(...authHeader(w.a.token));
      expect(list.status).toBe(200);
      expect(list.body.map((x: any) => x.id)).toContain(made.body.id);
    });

    it('the large-claim tag is a distinct pending state in the API, never accepted (Q38)', async () => {
      const made = await create();
      scenarioFor(w.a.tenantId, made.body.id, 'large-claim-tag');
      await http()
        .post(`${base}/${made.body.id}/submit`)
        .set(...authHeader(w.a.token));
      await runWorker(w.a.tenantId, made.body.id);
      const read = await http()
        .get(`${base}/${made.body.id}`)
        .set(...authHeader(w.a.token));
      expect(read.body).toMatchObject({
        status: 'PENDING_AT_PAYER',
        displayState: 'PENDING_LARGE_CLAIM',
        largeClaim: true,
        decision: null,
      });
    });

    it('an unknown outcome blocks follow-up and cancel with 409 and creates no message', async () => {
      const appt = await appointment('a', 2);
      const made = await create(
        w.a.token,
        { appointmentServiceIds: [appt.lines[0]] },
        idem(),
        appt.id,
      );
      scenarioFor(w.a.tenantId, made.body.id, 'timeout');
      await http()
        .post(`${base}/${made.body.id}/submit`)
        .set(...authHeader(w.a.token));
      await runWorker(w.a.tenantId, made.body.id);
      const read = await http()
        .get(`${base}/${made.body.id}`)
        .set(...authHeader(w.a.token));
      expect(read.body.status).toBe('OUTCOME_UNKNOWN');
      const count = async () =>
        Number(
          (
            await e2e.dataSource.query(
              `SELECT count(*)::int n FROM nphies_messages WHERE "tenantId" = $1`,
              [w.a.tenantId],
            )
          )[0].n,
        );
      const before = await count();
      const followUp = await http()
        .post(`${base}/${made.body.id}/follow-up`)
        .set(...authHeader(w.a.token))
        .set('Idempotency-Key', idem())
        .send({ appointmentServiceIds: [appt.lines[1]] });
      const cancel = await http()
        .post(`${base}/${made.body.id}/cancel`)
        .set(...authHeader(w.a.token))
        .set('Idempotency-Key', idem());
      expect(followUp.status).toBe(409);
      expect(cancel.status).toBe(409);
      expect(JSON.stringify(followUp.body)).toContain(
        'NPHIES_SUBJECT_NOT_SETTLED',
      );
      expect(await count()).toBe(before);
    });

    it('follow-up and cancel need an Idempotency-Key (400 without it)', async () => {
      const made = await create();
      expect(
        (
          await http()
            .post(`${base}/${made.body.id}/follow-up`)
            .set(...authHeader(w.a.token))
            .send({ appointmentServiceIds: [randomUUID()] })
        ).status,
      ).toBe(400);
      expect(
        (
          await http()
            .post(`${base}/${made.body.id}/cancel`)
            .set(...authHeader(w.a.token))
        ).status,
      ).toBe(400);
    });
  });

  it('clinic B can run its own flow independently (the controller serves a second clinic)', async () => {
    const appt = await appointment('b');
    const res = await http()
      .post(base)
      .set(...authHeader(w.b.token))
      .set('Idempotency-Key', idem())
      .send(body(appt.id, { coverageId: coverageB }));
    expect(res.status).toBe(201);
    expect(res.body.customerId).toBe(w.customerB);
  });
});
