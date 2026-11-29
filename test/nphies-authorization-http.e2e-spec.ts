/**
 * NPHIES spec 020, Phase 4 (T113): the prior-authorization controller over REAL HTTP, through the REAL guard stack
 * (JwtAuthGuard, ActiveTenantGuard, PermissionsGuard, SubscriptionAccessGuard, FeatureGuard) of the REAL AppModule,
 * against disposable Postgres and Redis, with the in-process SIMULATOR (nothing leaves the process).
 *
 *   1. unauthenticated and invalid tokens are 401;
 *   2. a caller without `nphies.authorizations.manage` (writes) or `nphies.read` (reads), or in a clinic without the
 *      feature, is 403;
 *   3. another clinic's authorization, customer and coverage are 404 and nothing is changed;
 *   4. `tenantId` (or any server-owned field) cannot be supplied through a body, a query string or a header;
 *   5. the flow: 201 draft, idempotency, 202 submit, the worker mirror, no identity number or member id in any response,
 *      an unknown outcome blocks restatement and cancel with 409, and an excluded claim type is a 400.
 */

// The simulator must be selected BEFORE AppModule is imported (the configuration is validated at import time).
process.env.NPHIES_ENVIRONMENT = 'simulated';

import request from 'supertest';
import { randomUUID } from 'node:crypto';

import { AuthorizationService } from '../src/modules/nphies/authorization/authorization.service';
import { NphiesGatewayFactory } from '../src/modules/nphies/transport/nphies-gateway.factory';
import { NphiesTransmitService } from '../src/modules/nphies/messaging/nphies-transmit.service';
import { deterministicGuid } from '../src/modules/nphies/messaging/nphies-ledger.service';
import { SimulatedNphiesGateway } from '../src/modules/nphies/transport/simulated-nphies.gateway';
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
  type NphiesWorld,
} from './utils/nphies-e2e-fixtures';

jest.setTimeout(120_000);

describe('NPHIES prior authorization over HTTP (real guards, simulator, disposable DB)', () => {
  let e2e: E2eApp;
  let w: NphiesWorld;
  let gateway: SimulatedNphiesGateway;
  let coverageA: string;
  let coverageB: string;
  let codeSystemId: string;
  let codeId: string;
  const http = () => request(e2e.app.getHttpServer());
  const idem = () => `e2e-${randomUUID()}`;
  const base = `${API}/nphies/authorizations`;
  const body = (over: Record<string, unknown> = {}) => ({
    customerId: w.customerA,
    coverageId: coverageA,
    claimType: 'PROFESSIONAL',
    serviceDate: '2026-03-01',
    items: [{ codeId, quantity: 1, unitPrice: 100 }],
    ...over,
  });
  const create = (
    token = w.a.token,
    over: Record<string, unknown> = {},
    key = idem(),
  ) =>
    http()
      .post(base)
      .set(...authHeader(token))
      .set('Idempotency-Key', key)
      .send(body(over));

  /** The worker: transmit the frozen message, then mirror the outcome on the authorization. */
  const runWorker = async (tenantId: string, authorizationId: string) => {
    const [{ outbound_message_id: messageId }] = await e2e.dataSource.query(
      `SELECT outbound_message_id FROM nphies_authorizations WHERE id = $1`,
      [authorizationId],
    );
    await e2e.dataSource.query(
      `UPDATE nphies_messages SET next_attempt_at = now() - interval '1 minute' WHERE id = $1 AND state = 'OUTCOME_UNKNOWN'`,
      [messageId],
    );
    const out = await e2e.moduleRef
      .get(NphiesTransmitService, { strict: false })
      .transmit(tenantId, messageId);
    await e2e.moduleRef
      .get(AuthorizationService, { strict: false })
      .applyOutcomeForMessage(tenantId, messageId);
    return out;
  };
  const scenarioFor = (tenantId: string, authorizationId: string, s: any) =>
    gateway.setScenario(
      deterministicGuid(tenantId, `authorization:${authorizationId}:bundle`),
      s,
    );

  beforeAll(async () => {
    e2e = await createE2eApp();
    await setPaidMode(e2e);
    w = await seedNphiesWorld(e2e, 'simulated');
    gateway = e2e.moduleRef
      .get(NphiesGatewayFactory, { strict: false })
      .resolve() as SimulatedNphiesGateway;
    const mk = async (customer: string, token: string) => {
      const res = await http()
        .post(`${API}/nphies/customers/${customer}/coverages`)
        .set(...authHeader(token))
        .send({ payerId: w.payerId, memberId: w.memberIdA });
      expect(res.status).toBe(201);
      return (res.body.id ?? res.body.data?.id) as string;
    };
    coverageA = await mk(w.customerA, w.a.token);
    coverageB = await mk(w.customerB, w.b.token);
    const [cs] = await e2e.dataSource.query(
      `INSERT INTO nphies_code_systems (uri, version, title) VALUES ($1, '1', 'synthetic') RETURNING id`,
      [`urn:synthetic:e2e-pa:${randomUUID().slice(0, 8)}`],
    );
    codeSystemId = cs.id;
    const [code] = await e2e.dataSource.query(
      `INSERT INTO nphies_codes (code_system_id, code, display_en) VALUES ($1, 'SVC-E2E', 'x') RETURNING id`,
      [codeSystemId],
    );
    codeId = code.id;
  });

  afterAll(async () => {
    if (w) await teardownNphiesWorld(e2e, w);
    if (codeSystemId) {
      await e2e.dataSource.query(
        `DELETE FROM nphies_codes WHERE code_system_id = $1`,
        [codeSystemId],
      );
      await e2e.dataSource.query(
        `DELETE FROM nphies_code_systems WHERE id = $1`,
        [codeSystemId],
      );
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
        () => http().post(base).send(body()),
        () => http().post(`${base}/${id}/submit`),
        () =>
          http().post(`${base}/${id}/restate`).send({ items: body().items }),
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
    let paA: string;
    beforeAll(async () => {
      const res = await create();
      expect(res.status).toBe(201);
      paA = res.body.id;
    });
    const routes = (id: string) => [
      { name: 'POST create', needs: 'manage', call: (t: string) => create(t) },
      {
        name: 'POST submit',
        needs: 'manage',
        call: (t: string) =>
          http()
            .post(`${base}/${id}/submit`)
            .set(...authHeader(t)),
      },
      {
        name: 'POST restate',
        needs: 'manage',
        call: (t: string) =>
          http()
            .post(`${base}/${id}/restate`)
            .set(...authHeader(t))
            .set('Idempotency-Key', idem())
            .send({ items: body().items }),
      },
      {
        name: 'POST cancel',
        needs: 'manage',
        call: (t: string) =>
          http()
            .post(`${base}/${id}/cancel`)
            .set(...authHeader(t))
            .set('Idempotency-Key', idem()),
      },
      {
        name: 'GET list',
        needs: 'read',
        call: (t: string) =>
          http()
            .get(base)
            .set(...authHeader(t)),
      },
      {
        name: 'GET one',
        needs: 'read',
        call: (t: string) =>
          http()
            .get(`${base}/${id}`)
            .set(...authHeader(t)),
      },
    ];

    it('a caller with no nphies.* slug is 403 on all six routes', async () => {
      for (const r of routes(paA))
        expect([r.name, (await r.call(w.noNphies.token)).status]).toEqual([
          r.name,
          403,
        ]);
    });

    it('nphies.read alone reads and cannot write', async () => {
      for (const r of routes(paA)) {
        const status = (await r.call(w.readOnly.token)).status;
        expect([r.name, status === 403 ? 403 : 'allowed']).toEqual([
          r.name,
          r.needs === 'read' ? 'allowed' : 403,
        ]);
      }
    });

    it('the receptionist (nphies.eligibility.run only) can neither write nor read authorizations', async () => {
      for (const r of routes(paA))
        expect([r.name, (await r.call(w.receptionist.token)).status]).toEqual([
          r.name,
          403,
        ]);
    });

    it('the owner passes every guard', async () => {
      for (const r of routes(paA)) {
        const status = (await r.call(w.a.token)).status;
        expect([r.name, [200, 201, 202, 409].includes(status)]).toEqual([
          r.name,
          true,
        ]);
      }
    });

    it('a clinic WITHOUT the nphies feature is 403 on every route even for its owner', async () => {
      for (const r of routes(paA))
        expect([r.name, (await r.call(w.c.token)).status]).toEqual([
          r.name,
          403,
        ]);
    });
  });

  // ===================================================================== 3. cross tenant
  describe('tenant isolation: another clinic is 404, never 200 and never 403, and nothing changes', () => {
    it("clinic B's owner cannot read, submit, restate, cancel or create against clinic A's rows", async () => {
      const made = await create();
      const id = made.body.id;
      const before = JSON.stringify(
        await e2e.dataSource.query(
          `SELECT id, status, version_no FROM nphies_authorizations WHERE "tenantId" = $1 ORDER BY id`,
          [w.a.tenantId],
        ),
      );
      const b = w.b.token;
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
          'restate',
          http()
            .post(`${base}/${id}/restate`)
            .set(...authHeader(b))
            .set('Idempotency-Key', idem())
            .send({ items: body().items }),
        ],
        [
          'cancel',
          http()
            .post(`${base}/${id}/cancel`)
            .set(...authHeader(b))
            .set('Idempotency-Key', idem()),
        ],
        ['create with a foreign customer', create(b)],
        [
          'create with a foreign coverage',
          create(b, { customerId: w.customerB, coverageId: coverageA }),
        ],
      ];
      for (const [label, call] of attempts) {
        const res = await call;
        expect([label, res.status]).toEqual([label, 404]);
        expect(JSON.stringify(res.body)).not.toContain(w.identityA);
        expect(JSON.stringify(res.body)).not.toContain(w.memberIdA);
      }
      expect(
        JSON.stringify(
          await e2e.dataSource.query(
            `SELECT id, status, version_no FROM nphies_authorizations WHERE "tenantId" = $1 ORDER BY id`,
            [w.a.tenantId],
          ),
        ),
      ).toBe(before);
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
    it('tenantId in a body is a 400 and creates nothing; in a query it is a 400; a tenant header changes nothing', async () => {
      const count = async () =>
        Number(
          (
            await e2e.dataSource.query(
              `SELECT count(*)::int n FROM nphies_authorizations WHERE "tenantId" = $1`,
              [w.b.tenantId],
            )
          )[0].n,
        );
      const before = await count();
      const bodyHijack = await create(w.a.token, { tenantId: w.b.tenantId });
      expect(bodyHijack.status).toBe(400);
      for (const field of [
        'status',
        'preAuthRef',
        'environment',
        'outboundMessageId',
        'versionNo',
      ]) {
        expect((await create(w.a.token, { [field]: 'x' })).status).toBe(400);
      }
      const queryHijack = await http()
        .get(`${base}?tenantId=${w.b.tenantId}`)
        .set(...authHeader(w.a.token));
      expect(queryHijack.status).toBe(400);
      const headerHijack = await http()
        .get(base)
        .set(...authHeader(w.a.token))
        .set('X-Tenant-Id', w.b.tenantId);
      expect(headerHijack.status).toBe(200);
      expect(JSON.stringify(headerHijack.body)).not.toContain(w.b.tenantId);
      expect(await count()).toBe(before);
    });
  });

  // ===================================================================== 5. flow
  describe('the flow', () => {
    it('create is 201 and idempotent; an excluded claim type, a missing key and a bad body are 400', async () => {
      const key = idem();
      const first = await create(w.a.token, {}, key);
      const again = await create(w.a.token, {}, key);
      expect(first.status).toBe(201);
      expect(again.body.id).toBe(first.body.id);
      expect(first.body).toMatchObject({
        status: 'DRAFT',
        claimType: 'PROFESSIONAL',
        versionNo: 1,
      });
      for (const claimType of ['INSTITUTIONAL', 'PHARMACY']) {
        expect((await create(w.a.token, { claimType })).status).toBe(400);
      }
      expect(
        (
          await http()
            .post(base)
            .set(...authHeader(w.a.token))
            .send(body())
        ).status,
      ).toBe(400);
      expect((await create(w.a.token, { items: [] })).status).toBe(400);
      expect(
        (
          await create(w.a.token, {
            items: [{ codeId: 'nope', quantity: 1, unitPrice: 1 }],
          })
        ).status,
      ).toBe(400);
      expect(
        (
          await create(w.a.token, {
            items: [{ codeId, quantity: -1, unitPrice: 1 }],
          })
        ).status,
      ).toBe(400);
      expect((await create(w.a.token, { customerId: 'nope' })).status).toBe(
        400,
      );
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
          `SELECT 1 FROM nphies_messages WHERE "tenantId" = $1 AND event_code = 'priorauth-request' AND focal_identifier_value = $2`,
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

    it('an unknown outcome blocks restatement and cancel with 409 and creates no message', async () => {
      const made = await create();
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
      const restate = await http()
        .post(`${base}/${made.body.id}/restate`)
        .set(...authHeader(w.a.token))
        .set('Idempotency-Key', idem())
        .send({ items: body().items });
      const cancel = await http()
        .post(`${base}/${made.body.id}/cancel`)
        .set(...authHeader(w.a.token))
        .set('Idempotency-Key', idem());
      expect(restate.status).toBe(409);
      expect(cancel.status).toBe(409);
      expect(JSON.stringify(restate.body)).toContain(
        'NPHIES_SUBJECT_NOT_SETTLED',
      );
      expect(await count()).toBe(before);
    });

    it('restate and cancel need an Idempotency-Key (400 without it)', async () => {
      const made = await create();
      expect(
        (
          await http()
            .post(`${base}/${made.body.id}/restate`)
            .set(...authHeader(w.a.token))
            .send({ items: body().items })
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
    const res = await create(w.b.token, {
      customerId: w.customerB,
      coverageId: coverageB,
    });
    expect(res.status).toBe(201);
    expect(res.body.customerId).toBe(w.customerB);
  });
});
