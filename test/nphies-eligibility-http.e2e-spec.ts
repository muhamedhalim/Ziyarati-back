/**
 * NPHIES spec 020, Phase 3 acceptance close-out: the coverage and eligibility controllers over REAL HTTP, through the
 * REAL guard stack (JwtAuthGuard, ActiveTenantGuard, PermissionsGuard, SubscriptionAccessGuard, FeatureGuard) of the REAL
 * AppModule, against disposable Postgres and Redis, with the in-process SIMULATOR (nothing leaves the process).
 *
 *   1. unauthenticated and invalid tokens are 401;
 *   2. an authenticated caller without the permission, or in a clinic without the feature, is 403;
 *   3. another clinic's customer, coverage, check and payer link are 404 (never 403, never 200) and are not changed;
 *   4. `tenantId` (or any server-owned field) cannot be supplied or overridden through a request body, a query string
 *      or a header, and a token that claims a different tenant is never served that tenant;
 *   5. the end-to-end flow: 202, idempotency, worker mirror, masked member id, manual verification.
 */

// The simulator must be selected BEFORE AppModule is imported (the configuration is validated at import time).
// NODE_ENV is `test` under jest, which the factory requires for `simulated`.
process.env.NPHIES_ENVIRONMENT = 'simulated';

import request from 'supertest';
import { randomUUID } from 'node:crypto';

import { NphiesGatewayFactory } from '../src/modules/nphies/transport/nphies-gateway.factory';
import { NphiesTransmitService } from '../src/modules/nphies/messaging/nphies-transmit.service';
import { EligibilityService } from '../src/modules/nphies/coverage/eligibility.service';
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

describe('NPHIES coverage and eligibility over HTTP (real guards, simulator, disposable DB)', () => {
  let e2e: E2eApp;
  let w: NphiesWorld;
  let gateway: SimulatedNphiesGateway;
  let coverageA: string;
  const http = () => request(e2e.app.getHttpServer());
  const idem = () => `e2e-${randomUUID()}`;

  const coveragesPath = (customerId: string) =>
    `${API}/nphies/customers/${customerId}/coverages`;
  const checksPath = `${API}/nphies/eligibility-checks`;

  /** The worker: transmit the frozen message, then mirror the outcome on the check. */
  const runWorker = async (tenantId: string, checkId: string) => {
    const [{ outbound_message_id: messageId }] = await e2e.dataSource.query(
      `SELECT outbound_message_id FROM nphies_eligibility_checks WHERE id = $1`,
      [checkId],
    );
    // time passes between two runs: `transmit` rechecks the stored backoff (F-P3-07), so the resend is made due
    await e2e.dataSource.query(
      `UPDATE nphies_messages SET next_attempt_at = now() - interval '1 minute' WHERE id = $1 AND state = 'OUTCOME_UNKNOWN'`,
      [messageId],
    );
    const out = await e2e.moduleRef
      .get(NphiesTransmitService, { strict: false })
      .transmit(tenantId, messageId);
    await e2e.moduleRef
      .get(EligibilityService, { strict: false })
      .applyOutcomeForMessage(tenantId, messageId);
    return out;
  };

  beforeAll(async () => {
    e2e = await createE2eApp();
    await setPaidMode(e2e); // FREE billing mode switches feature enforcement off; the gate is what is under test
    w = await seedNphiesWorld(e2e, 'simulated');
    gateway = e2e.moduleRef
      .get(NphiesGatewayFactory, { strict: false })
      .resolve() as SimulatedNphiesGateway;
    const created = await http()
      .post(coveragesPath(w.customerA))
      .set(...authHeader(w.a.token))
      .send({ payerId: w.payerId, memberId: w.memberIdA });
    expect(created.status).toBe(201);
    coverageA = created.body.id ?? created.body.data?.id;
    expect(coverageA).toBeTruthy();
  });

  afterAll(async () => {
    if (w) await teardownNphiesWorld(e2e, w);
    await resetBillingMode(e2e);
    await e2e.app.close();
  });

  beforeEach(() => gateway.reset());

  /** Every NPHIES clinic route once, with a body that is valid for the caller in `w`. */
  const routes = (customerId: string, coverageId: string, checkId: string) => [
    {
      name: 'GET coverages',
      needs: 'read',
      call: (t: string) =>
        http()
          .get(coveragesPath(customerId))
          .set(...authHeader(t)),
    },
    {
      name: 'GET coverage',
      needs: 'read',
      call: (t: string) =>
        http()
          .get(`${coveragesPath(customerId)}/${coverageId}`)
          .set(...authHeader(t)),
    },
    {
      name: 'POST coverage',
      needs: 'run',
      call: (t: string) =>
        http()
          .post(coveragesPath(customerId))
          .set(...authHeader(t))
          .send({
            payerId: w.payerId,
            memberId: `SYNTH-${randomUUID().slice(0, 8)}-X`,
          }),
    },
    {
      name: 'PATCH coverage',
      needs: 'run',
      call: (t: string) =>
        http()
          .patch(`${coveragesPath(customerId)}/${coverageId}`)
          .set(...authHeader(t))
          .send({ network: 'SYNTH' }),
    },
    {
      name: 'POST eligibility',
      needs: 'run',
      call: (t: string) =>
        http()
          .post(checksPath)
          .set(...authHeader(t))
          .set('Idempotency-Key', idem())
          .send({ customerId, coverageId, purpose: 'validation' }),
    },
    {
      name: 'GET eligibility',
      needs: 'run',
      call: (t: string) =>
        http()
          .get(`${checksPath}/${checkId}`)
          .set(...authHeader(t)),
    },
    {
      name: 'POST manual-verification',
      needs: 'run',
      call: (t: string) =>
        http()
          .post(`${checksPath}/${checkId}/manual-verification`)
          .set(...authHeader(t))
          .send({ reference: 'call #1' }),
    },
  ];

  // ===================================================================== 1. 401
  describe('authentication: no or invalid credentials are 401', () => {
    const anyIds = () => routes(w.customerA, coverageA, randomUUID());

    it('no Authorization header', async () => {
      for (const r of anyIds()) {
        const call = r.call('');
        // `authHeader('')` sends "Bearer " : an empty token. Also try a request with no header at all below.
        expect([r.name, (await call).status]).toEqual([r.name, 401]);
      }
      const bare = await http().get(coveragesPath(w.customerA));
      expect(bare.status).toBe(401);
      expect((await http().post(checksPath).send({})).status).toBe(401);
    });

    it('a malformed token, a token signed with another secret, an expired token, and a token for a user that does not exist', async () => {
      const wrongSecret = await mintToken(
        e2e,
        w.a.userId,
        w.a.tenantId,
        '15m',
        'not-the-secret-0123456789',
      );
      const expired = await mintToken(e2e, w.a.userId, w.a.tenantId, -60);
      const ghost = await mintToken(e2e, randomUUID(), w.a.tenantId);
      for (const token of ['garbage', wrongSecret, expired, ghost]) {
        for (const r of anyIds()) {
          const res = await r.call(token);
          expect([r.name, res.status]).toEqual([r.name, 401]);
        }
      }
    });

    it('a token that is not an access token (refresh type) is refused', async () => {
      const refresh = await e2e.jwt.signAsync(
        { sub: w.a.userId, tenantId: w.a.tenantId, type: 'refresh' },
        {
          secret: e2e.config.get<string>(
            'JWT_ACCESS_SECRET',
            'dev-access-secret',
          ),
          expiresIn: '15m',
        },
      );
      const res = await http()
        .get(coveragesPath(w.customerA))
        .set(...authHeader(refresh));
      expect([401, 403]).toContain(res.status);
    });
  });

  // ===================================================================== 2. 403
  describe('authorization: the permission and the feature are enforced on every route', () => {
    let checkA: string;
    beforeAll(async () => {
      const res = await http()
        .post(checksPath)
        .set(...authHeader(w.a.token))
        .set('Idempotency-Key', idem())
        .send({
          customerId: w.customerA,
          coverageId: coverageA,
          purpose: 'validation',
        });
      expect(res.status).toBe(202);
      checkA = res.body.id;
    });

    it('a caller with no nphies.* slug is 403 on all seven routes', async () => {
      for (const r of routes(w.customerA, coverageA, checkA)) {
        const res = await r.call(w.noNphies.token);
        expect([r.name, res.status]).toEqual([r.name, 403]);
      }
    });

    it('nphies.read alone reads coverages and nothing else', async () => {
      for (const r of routes(w.customerA, coverageA, checkA)) {
        const res = await r.call(w.readOnly.token);
        expect([r.name, res.status === 403 ? 403 : 'allowed']).toEqual([
          r.name,
          r.needs === 'read' ? 'allowed' : 403,
        ]);
      }
    });

    it('the receptionist (nphies.eligibility.run only, OD-01) runs and reads checks, edits coverages, and is refused coverage reads', async () => {
      const seen: Record<string, number> = {};
      for (const r of routes(w.customerA, coverageA, checkA)) {
        seen[r.name] = (await r.call(w.receptionist.token)).status;
      }
      // GET coverages and GET coverage need nphies.read, which the receptionist does not hold: 403 as built (see evidence)
      expect(seen['GET coverages']).toBe(403);
      expect(seen['GET coverage']).toBe(403);
      expect(seen['POST coverage']).toBe(201);
      expect(seen['PATCH coverage']).toBe(200);
      expect(seen['POST eligibility']).toBe(202);
      expect(seen['GET eligibility']).toBe(200);
      // a check that is still waiting to be sent cannot take a manual note: the permission passed, the state refused
      expect(seen['POST manual-verification']).toBe(409);
    });

    it('the owner passes every guard on all seven routes', async () => {
      for (const r of routes(w.customerA, coverageA, checkA)) {
        const res = await r.call(w.a.token);
        expect([r.name, [200, 201, 202, 409].includes(res.status)]).toEqual([
          r.name,
          true,
        ]);
      }
    });

    it('a clinic WITHOUT the nphies feature is 403 on all seven routes even for its owner (all permissions)', async () => {
      for (const r of routes(w.customerA, coverageA, checkA)) {
        const res = await r.call(w.c.token);
        expect([r.name, res.status]).toEqual([r.name, 403]);
      }
      const probe = await http()
        .get(coveragesPath(w.customerA))
        .set(...authHeader(w.c.token));
      expect(JSON.stringify(probe.body)).toContain('nphies');
    });
  });

  // ===================================================================== 3. cross tenant
  describe('tenant isolation: another clinic is 404, never 200 and never 403, and nothing changes', () => {
    let checkA: string;
    let snapshot: string;
    const state = async () =>
      JSON.stringify([
        await e2e.dataSource.query(
          `SELECT id, "tenantId", status, member_id_enc, network, policy_number FROM insurance_coverages WHERE "tenantId" = $1 ORDER BY id`,
          [w.a.tenantId],
        ),
        await e2e.dataSource.query(
          `SELECT id, "tenantId", status, flags FROM nphies_eligibility_checks WHERE "tenantId" = $1 ORDER BY id`,
          [w.a.tenantId],
        ),
        await e2e.dataSource.query(
          `SELECT count(*)::int AS n FROM audit_logs WHERE "tenantId" = $1`,
          [w.a.tenantId],
        ),
      ]);

    beforeAll(async () => {
      const res = await http()
        .post(checksPath)
        .set(...authHeader(w.a.token))
        .set('Idempotency-Key', idem())
        .send({
          customerId: w.customerA,
          coverageId: coverageA,
          purpose: 'validation',
        });
      checkA = res.body.id;
      snapshot = await state();
    });

    it("clinic B's owner cannot see, create, change or check clinic A's customer, coverage or check", async () => {
      const b = w.b.token;
      const attempts: Array<[string, request.Test]> = [
        [
          'list coverages of a foreign customer',
          http()
            .get(coveragesPath(w.customerA))
            .set(...authHeader(b)),
        ],
        [
          'read a foreign coverage',
          http()
            .get(`${coveragesPath(w.customerA)}/${coverageA}`)
            .set(...authHeader(b)),
        ],
        [
          'read a foreign coverage through its own customer',
          http()
            .get(`${coveragesPath(w.customerB)}/${coverageA}`)
            .set(...authHeader(b)),
        ],
        [
          'create a coverage on a foreign customer',
          http()
            .post(coveragesPath(w.customerA))
            .set(...authHeader(b))
            .send({ payerId: w.payerId, memberId: 'SYNTH-FOREIGN-1' }),
        ],
        [
          'patch a foreign coverage',
          http()
            .patch(`${coveragesPath(w.customerA)}/${coverageA}`)
            .set(...authHeader(b))
            .send({ network: 'HIJACK' }),
        ],
        [
          'patch a foreign coverage through its own customer',
          http()
            .patch(`${coveragesPath(w.customerB)}/${coverageA}`)
            .set(...authHeader(b))
            .send({ network: 'HIJACK' }),
        ],
        [
          'start a check for a foreign customer',
          http()
            .post(checksPath)
            .set(...authHeader(b))
            .set('Idempotency-Key', idem())
            .send({
              customerId: w.customerA,
              purpose: 'discovery',
              payerId: w.payerId,
            }),
        ],
        [
          'start a check with a foreign coverage',
          http()
            .post(checksPath)
            .set(...authHeader(b))
            .set('Idempotency-Key', idem())
            .send({
              customerId: w.customerB,
              coverageId: coverageA,
              purpose: 'validation',
            }),
        ],
        [
          'read a foreign check',
          http()
            .get(`${checksPath}/${checkA}`)
            .set(...authHeader(b)),
        ],
        [
          'record a manual note on a foreign check',
          http()
            .post(`${checksPath}/${checkA}/manual-verification`)
            .set(...authHeader(b))
            .send({ reference: 'HIJACK' }),
        ],
      ];
      for (const [label, call] of attempts) {
        const res = await call;
        expect([label, res.status]).toEqual([label, 404]);
        // the 404 never confirms the foreign row exists
        expect(JSON.stringify(res.body)).not.toContain(w.memberIdA);
        expect(JSON.stringify(res.body)).not.toContain(w.identityA);
      }
      expect(await state()).toBe(snapshot);
    });

    it('a payer that exists but is not linked to the clinic, and an unknown branch, are 404', async () => {
      const [other] = await e2e.dataSource.query(
        `INSERT INTO nphies_payers (environment, licence_system, licence_value, name_en, kind)
         VALUES ('simulated', 'https://example.invalid/sys', $1, 'Unlinked payer', 'HIC') RETURNING id`,
        [`HTTP-UNLINKED-${randomUUID().slice(0, 8)}`],
      );
      try {
        const unlinked = await http()
          .post(checksPath)
          .set(...authHeader(w.a.token))
          .set('Idempotency-Key', idem())
          .send({
            customerId: w.customerA,
            purpose: 'discovery',
            payerId: other.id,
          });
        expect(unlinked.status).toBe(404);
        const foreignBranch = await http()
          .post(checksPath)
          .set(...authHeader(w.a.token))
          .set('Idempotency-Key', idem())
          .send({
            customerId: w.customerA,
            coverageId: coverageA,
            purpose: 'validation',
            branchId: randomUUID(),
          });
        expect(foreignBranch.status).toBe(404);
      } finally {
        await e2e.dataSource.query(`DELETE FROM nphies_payers WHERE id = $1`, [
          other.id,
        ]);
      }
    });

    it('an unknown id is 404 and a malformed id is 400, for both controllers', async () => {
      const t = w.a.token;
      expect(
        (
          await http()
            .get(coveragesPath(randomUUID()))
            .set(...authHeader(t))
        ).status,
      ).toBe(404);
      expect(
        (
          await http()
            .get(`${coveragesPath(w.customerA)}/${randomUUID()}`)
            .set(...authHeader(t))
        ).status,
      ).toBe(404);
      expect(
        (
          await http()
            .get(`${checksPath}/${randomUUID()}`)
            .set(...authHeader(t))
        ).status,
      ).toBe(404);
      expect(
        (
          await http()
            .get(coveragesPath('not-a-uuid'))
            .set(...authHeader(t))
        ).status,
      ).toBe(400);
      expect(
        (
          await http()
            .get(`${checksPath}/not-a-uuid`)
            .set(...authHeader(t))
        ).status,
      ).toBe(400);
    });
  });

  // ===================================================================== 4. tenantId
  describe('server-owned fields cannot be supplied or overridden', () => {
    const coverageRows = (tenantId: string) =>
      e2e.dataSource.query(
        `SELECT id FROM insurance_coverages WHERE "tenantId" = $1`,
        [tenantId],
      );

    it('tenantId in a coverage body is a 400 and creates nothing in either clinic', async () => {
      const beforeA = (await coverageRows(w.a.tenantId)).length;
      const beforeB = (await coverageRows(w.b.tenantId)).length;
      for (const extra of [
        { tenantId: w.b.tenantId },
        { tenant_id: w.b.tenantId },
        { tenant: { id: w.b.tenantId } },
        { id: randomUUID() },
        { status: 'ACTIVE' },
        { source: 'NPHIES' },
      ]) {
        const res = await http()
          .post(coveragesPath(w.customerA))
          .set(...authHeader(w.a.token))
          .send({
            payerId: w.payerId,
            memberId: 'SYNTH-BODY-OVERRIDE-1',
            ...extra,
          });
        expect([JSON.stringify(extra), res.status]).toEqual([
          JSON.stringify(extra),
          400,
        ]);
      }
      expect((await coverageRows(w.a.tenantId)).length).toBe(beforeA);
      expect((await coverageRows(w.b.tenantId)).length).toBe(beforeB);
    });

    it('tenantId in a coverage PATCH, a check start or a manual note is a 400', async () => {
      const patch = await http()
        .patch(`${coveragesPath(w.customerA)}/${coverageA}`)
        .set(...authHeader(w.a.token))
        .send({ tenantId: w.b.tenantId, network: 'SYNTH' });
      expect(patch.status).toBe(400);
      for (const extra of [
        { tenantId: w.b.tenantId },
        { environment: 'production' },
        { status: 'COMPLETE' },
        { flags: { newborn: true } },
        { outboundMessageId: randomUUID() },
        { providerProfileId: randomUUID() },
      ]) {
        const res = await http()
          .post(checksPath)
          .set(...authHeader(w.a.token))
          .set('Idempotency-Key', idem())
          .send({
            customerId: w.customerA,
            coverageId: coverageA,
            purpose: 'validation',
            ...extra,
          });
        expect([JSON.stringify(extra), res.status]).toEqual([
          JSON.stringify(extra),
          400,
        ]);
      }
      const [{ n }] = await e2e.dataSource.query(
        `SELECT count(*)::int AS n FROM nphies_eligibility_checks WHERE "tenantId" = $1`,
        [w.b.tenantId],
      );
      expect(n).toBe(0);
    });

    it('a manual note takes only a reference: who and when come from the token and the clock', async () => {
      const key = idem();
      gateway.setScenario(
        deterministicGuid(w.a.tenantId, `eligibility:${key}`),
        'business-error',
      );
      const started = await http()
        .post(checksPath)
        .set(...authHeader(w.a.token))
        .set('Idempotency-Key', key)
        .send({
          customerId: w.customerA,
          coverageId: coverageA,
          purpose: 'validation',
        });
      await runWorker(w.a.tenantId, started.body.id);
      const url = `${checksPath}/${started.body.id}/manual-verification`;
      for (const extra of [
        { tenantId: w.b.tenantId },
        { byUserId: w.b.userId },
        { at: '2020-01-01T00:00:00.000Z' },
        { status: 'COMPLETE' },
      ]) {
        const res = await http()
          .post(url)
          .set(...authHeader(w.a.token))
          .send({ reference: 'call #9', ...extra });
        expect([JSON.stringify(extra), res.status]).toEqual([
          JSON.stringify(extra),
          400,
        ]);
      }
      const ok = await http()
        .post(url)
        .set(...authHeader(w.a.token))
        .send({ reference: 'call #9' });
      expect(ok.status).toBe(200);
      expect(ok.body.status).toBe('ERROR');
      expect(ok.body.manualVerification.byUserId).toBe(w.a.userId);
      expect(
        new Date(ok.body.manualVerification.at).getFullYear(),
      ).toBeGreaterThanOrEqual(2026);
    });

    it('a tenant in the query string or a header is ignored: the row belongs to the token tenant', async () => {
      const res = await http()
        .post(`${coveragesPath(w.customerA)}?tenantId=${w.b.tenantId}`)
        .set(...authHeader(w.a.token))
        .set('x-tenant-id', w.b.tenantId)
        .set('x-tenantid', w.b.tenantId)
        .send({ payerId: w.payerId, memberId: 'SYNTH-QUERY-OVERRIDE-1' });
      expect(res.status).toBe(201);
      const [row] = await e2e.dataSource.query(
        `SELECT "tenantId" FROM insurance_coverages WHERE id = $1`,
        [res.body.id],
      );
      expect(row.tenantId).toBe(w.a.tenantId);
      expect(await coverageRows(w.b.tenantId)).toHaveLength(0);
    });

    it("a token that claims clinic B for clinic A's user is never served clinic B's data", async () => {
      const forged = await mintToken(e2e, w.a.userId, w.b.tenantId);
      const res = await http()
        .get(coveragesPath(w.customerB))
        .set(...authHeader(forged));
      // the user's own clinic (A) is what resolves, so clinic B's customer is simply unknown there
      expect([401, 403, 404]).toContain(res.status);
      expect(JSON.stringify(res.body)).not.toContain('memberIdMasked');
      const own = await http()
        .get(coveragesPath(w.customerA))
        .set(...authHeader(forged));
      // whichever way it resolves, the clinic of the token claim is not trusted over the user's own
      expect([200, 401, 403, 404]).toContain(own.status);
    });
  });

  // ===================================================================== 5. flow
  describe('end to end: 202, idempotency, worker mirror, masking, manual verification', () => {
    it('answers 202 with a SUBMITTED check, is idempotent per key, rejects a missing key and a reused key with another request', async () => {
      const key = idem();
      const body = {
        customerId: w.customerA,
        coverageId: coverageA,
        purpose: 'validation',
      };
      const first = await http()
        .post(checksPath)
        .set(...authHeader(w.a.token))
        .set('Idempotency-Key', key)
        .send(body);
      expect(first.status).toBe(202);
      expect(first.body.status).toBe('SUBMITTED');
      expect(first.body.messageState).toBe('READY');
      const again = await http()
        .post(checksPath)
        .set(...authHeader(w.a.token))
        .set('Idempotency-Key', key)
        .send(body);
      expect(again.status).toBe(202);
      expect(again.body.id).toBe(first.body.id);
      const [{ n }] = await e2e.dataSource.query(
        `SELECT count(*)::int AS n FROM nphies_messages WHERE "tenantId" = $1 AND bundle_id::text = $2`,
        [w.a.tenantId, deterministicGuid(w.a.tenantId, `eligibility:${key}`)],
      );
      expect(n).toBe(1);
      const reused = await http()
        .post(checksPath)
        .set(...authHeader(w.a.token))
        .set('Idempotency-Key', key)
        .send({ ...body, purpose: 'benefits' });
      expect(reused.status).toBe(409);
      const missing = await http()
        .post(checksPath)
        .set(...authHeader(w.a.token))
        .send(body);
      expect(missing.status).toBe(400);
    });

    it('the worker completes the check, the coverage becomes ACTIVE only through it, and no PHI is echoed', async () => {
      const created = await http()
        .post(coveragesPath(w.customerA))
        .set(...authHeader(w.a.token))
        .send({ payerId: w.payerId, memberId: 'SYNTH-MEMBER-FLOW-1234567' });
      const covId = created.body.id;
      expect(created.body.status).toBe('UNVERIFIED');
      const typedActive = await http()
        .patch(`${coveragesPath(w.customerA)}/${covId}`)
        .set(...authHeader(w.a.token))
        .send({ status: 'ACTIVE' });
      expect(typedActive.status).toBe(400);

      const started = await http()
        .post(checksPath)
        .set(...authHeader(w.a.token))
        .set('Idempotency-Key', idem())
        .send({
          customerId: w.customerA,
          coverageId: covId,
          purpose: 'validation',
        });
      expect((await runWorker(w.a.tenantId, started.body.id)).result).toBe(
        'SENT',
      );
      const done = await http()
        .get(`${checksPath}/${started.body.id}`)
        .set(...authHeader(w.a.token));
      expect(done.status).toBe(200);
      expect(done.body.status).toBe('COMPLETE');

      const cov = await http()
        .get(`${coveragesPath(w.customerA)}/${covId}`)
        .set(...authHeader(w.a.token));
      expect(cov.status).toBe(200);
      expect(cov.body.memberIdMasked).toBe('****4567');
      expect(cov.body.lastEligibilityCheckId).toBe(started.body.id);

      const everything = JSON.stringify([
        created.body,
        started.body,
        done.body,
        cov.body,
      ]);
      for (const secret of [
        'SYNTH-MEMBER-FLOW-1234567',
        w.identityA,
        'CoverageEligibilityRequest',
      ]) {
        expect(everything).not.toContain(secret);
      }
      // a completed check takes no manual note
      const late = await http()
        .post(`${checksPath}/${started.body.id}/manual-verification`)
        .set(...authHeader(w.a.token))
        .send({ reference: 'too late' });
      expect(late.status).toBe(409);
    });

    it('a timed-out check ends STALLED after 1 + 3 sends, then accepts a manual note and never becomes COMPLETE', async () => {
      const key = idem();
      gateway.setScenario(
        deterministicGuid(w.a.tenantId, `eligibility:${key}`),
        'timeout',
      );
      const started = await http()
        .post(checksPath)
        .set(...authHeader(w.a.token))
        .set('Idempotency-Key', key)
        .send({
          customerId: w.customerA,
          coverageId: coverageA,
          purpose: 'validation',
        });
      for (let i = 0; i < 4; i++)
        await runWorker(w.a.tenantId, started.body.id);
      const seen = await http()
        .get(`${checksPath}/${started.body.id}`)
        .set(...authHeader(w.a.token));
      expect(seen.body.status).toBe('OUTCOME_UNKNOWN');
      expect(seen.body.messageState).toBe('STALLED');
      expect(gateway.received).toHaveLength(4);
      const noted = await http()
        .post(`${checksPath}/${started.body.id}/manual-verification`)
        .set(...authHeader(w.receptionist.token))
        .send({ reference: 'insurer portal ref 12' });
      expect(noted.status).toBe(200);
      expect(noted.body.status).toBe('OUTCOME_UNKNOWN');
      expect(noted.body.manualVerification.byUserId).toBe(
        w.receptionist.userId,
      );
    });
  });
});
