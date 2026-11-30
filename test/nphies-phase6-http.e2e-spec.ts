/**
 * NPHIES spec 020, Phase 6 (T144, T150, T151, T152, T159, T160): the poll, communication, payment-reconciliation, STALLED and
 * status-check routes over REAL HTTP, through the REAL guard stack of the REAL AppModule, against disposable Postgres and
 * Redis, with the in-process SIMULATOR (nothing leaves the process).
 *
 *   1. unauthenticated and invalid tokens are 401 on every new route;
 *   2. each route's permission is enforced (nphies.read, nphies.claims.submit, nphies.payments.read/confirm,
 *      nphies.settings.manage), so a read-only user and a clinic without NPHIES are 403;
 *   3. another clinic's profile, claim and advice are 404;
 *   4. bodies cannot carry a tenant, an environment, a status or any server-owned field (400);
 *   5. the manual poll only queues (202) and is rate limited per clinic (429).
 * The business flows (allocation, mismatch checks, confirmation, notice, settlement, communication, polling) are proved
 * against real Postgres in the `*.real-data.spec.ts` files next to the code.
 */
process.env.NPHIES_ENVIRONMENT = 'simulated';

import request from 'supertest';
import { randomUUID } from 'node:crypto';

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
  seedNphiesWorld,
  teardownNphiesWorld,
  userWithRoles,
  type Actor,
  type NphiesWorld,
} from './utils/nphies-e2e-fixtures';

jest.setTimeout(180_000);

describe('NPHIES Phase 6 routes over HTTP (real guards, simulator, disposable DB)', () => {
  let e2e: E2eApp;
  let w: NphiesWorld;
  let submitOnly: Actor;
  let profileA: string;
  let profileB: string;
  const extraRoleIds: string[] = [];
  const http = () => request(e2e.app.getHttpServer());
  const unknown = randomUUID();

  const ROUTES: Array<[string, string, string?]> = [
    ['get', `${API}/nphies/payment-reconciliations`],
    ['get', `${API}/nphies/payment-reconciliations/${unknown}`],
    [
      'post',
      `${API}/nphies/payment-reconciliations/${unknown}/resolve-mismatch`,
    ],
    [
      'post',
      `${API}/nphies/payment-reconciliations/${unknown}/confirm-receipt`,
    ],
    ['get', `${API}/nphies/communications`],
    ['post', `${API}/nphies/communications`],
    ['post', `${API}/nphies/poll`],
    ['get', `${API}/nphies/stalled`],
    ['post', `${API}/nphies/claims/${unknown}/status-check`],
  ];
  const call = (method: string, url: string, token?: string) => {
    const r = (http() as any)[method](url);
    return token ? r.set(...authHeader(token)) : r;
  };

  beforeAll(async () => {
    e2e = await createE2eApp();
    await setPaidMode(e2e);
    w = await seedNphiesWorld(e2e, 'simulated');
    submitOnly = await userWithRoles(
      e2e,
      w.a.tenantId,
      'p6-submit',
      { slugs: [PERMISSION.NPHIES_READ, PERMISSION.NPHIES_CLAIMS_SUBMIT] },
      extraRoleIds,
    );
    profileA = (
      await e2e.dataSource.query(
        `SELECT id FROM nphies_provider_profiles WHERE "tenantId" = $1`,
        [w.a.tenantId],
      )
    )[0].id;
    profileB = (
      await e2e.dataSource.query(
        `SELECT id FROM nphies_provider_profiles WHERE "tenantId" = $1`,
        [w.b.tenantId],
      )
    )[0].id;
  });

  afterAll(async () => {
    if (w) {
      await e2e.dataSource.query(
        `DELETE FROM outbox_jobs WHERE payload->>'tenantId' = ANY($1)`,
        [[w.a.tenantId, w.b.tenantId]],
      );
      await e2e.dataSource
        .query(`DELETE FROM user_roles WHERE "roleId" = ANY($1)`, [
          extraRoleIds,
        ])
        .catch(() => undefined);
      await teardownNphiesWorld(e2e, w);
    }
    await resetBillingMode(e2e);
    await e2e?.app.close();
  });

  describe('authentication and permissions', () => {
    it.each(ROUTES)(
      '%s %s is 401 without a token and with an invalid one',
      async (method, url) => {
        expect((await call(method, url)).status).toBe(401);
        expect((await call(method, url, 'not.a.token')).status).toBe(401);
      },
    );

    it.each([
      ['get', `${API}/nphies/payment-reconciliations`],
      [
        'post',
        `${API}/nphies/payment-reconciliations/${unknown}/confirm-receipt`,
      ],
      [
        'post',
        `${API}/nphies/payment-reconciliations/${unknown}/resolve-mismatch`,
      ],
      ['get', `${API}/nphies/stalled`],
    ])(
      '%s %s is 403 for a user who holds only nphies.read and nphies.claims.submit',
      async (method, url) => {
        const res = await call(method, url, submitOnly.token).send({});
        expect(res.status).toBe(403);
      },
    );

    it.each([
      ['post', `${API}/nphies/poll`],
      ['post', `${API}/nphies/communications`],
      ['post', `${API}/nphies/claims/${unknown}/status-check`],
    ])(
      '%s %s is 403 for a read-only user and for a clinic user without NPHIES',
      async (method, url) => {
        for (const who of [w.readOnly, w.noNphies]) {
          const res = await call(method, url, who.token)
            .set('Idempotency-Key', 'k1')
            .send({});
          expect(res.status).toBe(403);
        }
      },
    );

    it('reading communications needs nphies.read: a user without NPHIES is 403', async () => {
      expect(
        (await call('get', `${API}/nphies/communications`, w.noNphies.token))
          .status,
      ).toBe(403);
      expect(
        (await call('get', `${API}/nphies/communications`, w.readOnly.token))
          .status,
      ).toBe(200);
    });
  });

  describe('payer advice', () => {
    it('lists nothing for a clinic with no advice, and 404s an unknown advice with the stable reason', async () => {
      const list = await call(
        'get',
        `${API}/nphies/payment-reconciliations`,
        w.a.token,
      );
      expect(list.status).toBe(200);
      expect(list.body.data ?? list.body).toEqual([]);
      const one = await call(
        'get',
        `${API}/nphies/payment-reconciliations/${unknown}`,
        w.a.token,
      );
      expect(one.status).toBe(404);
      expect(JSON.stringify(one.body)).toContain(
        'NPHIES_RECONCILIATION_NOT_FOUND',
      );
      const claim = await call(
        'get',
        `${API}/nphies/payment-reconciliations/claims/${unknown}/settlement`,
        w.a.token,
      );
      expect(claim.status).toBe(404);
    });

    it('confirm-receipt and resolve-mismatch validate the body and refuse a server-owned field', async () => {
      const confirm = `${API}/nphies/payment-reconciliations/${unknown}/confirm-receipt`;
      expect(
        (await call('post', confirm, w.a.token).send({ receivedAmount: -1 }))
          .status,
      ).toBe(400);
      expect(
        (await call('post', confirm, w.a.token).send({ receivedAmount: 1.234 }))
          .status,
      ).toBe(400);
      expect(
        (
          await call('post', confirm, w.a.token).send({
            receivedAmount: 10,
            tenantId: w.b.tenantId,
          })
        ).status,
      ).toBe(400);
      expect(
        (
          await call('post', confirm, w.a.token).send({
            receivedAmount: 10,
            status: 'SETTLED',
          })
        ).status,
      ).toBe(400);
      expect(
        (await call('post', confirm, w.a.token).send({ receivedAmount: 10 }))
          .status,
      ).toBe(404);
      const resolve = `${API}/nphies/payment-reconciliations/${unknown}/resolve-mismatch`;
      expect(
        (
          await call('post', resolve, w.a.token).send({
            resolution: 'SETTLE_IT',
            reasonCode: 'X1',
          })
        ).status,
      ).toBe(400);
      expect(
        (
          await call('post', resolve, w.a.token).send({
            resolution: 'HELD_FOR_PAYER',
            reasonCode: 'bad code',
          })
        ).status,
      ).toBe(400);
      expect(
        (
          await call('post', resolve, w.a.token).send({
            resolution: 'HELD_FOR_PAYER',
            reasonCode: 'ASKED_PAYER',
            amount: 5,
          })
        ).status,
      ).toBe(400);
      expect(
        (
          await call('post', resolve, w.a.token).send({
            resolution: 'HELD_FOR_PAYER',
            reasonCode: 'ASKED_PAYER',
          })
        ).status,
      ).toBe(404);
    });
  });

  describe('communications', () => {
    it("answers 400 for a missing Idempotency-Key, an unknown type or a server-owned field, and 404 for a subject that is not this clinic's", async () => {
      const url = `${API}/nphies/communications`;
      const good = { aboutType: 'CLAIM', aboutId: unknown, text: 'hello' };
      expect((await call('post', url, w.a.token).send(good)).status).toBe(400);
      expect(
        (
          await call('post', url, w.a.token)
            .set('Idempotency-Key', 'k-1')
            .send({ ...good, aboutType: 'EVERYTHING' })
        ).status,
      ).toBe(400);
      expect(
        (
          await call('post', url, w.a.token)
            .set('Idempotency-Key', 'k-1')
            .send({ ...good, tenantId: w.b.tenantId })
        ).status,
      ).toBe(400);
      expect(
        (
          await call('post', url, w.a.token)
            .set('Idempotency-Key', 'k-1')
            .send({ ...good, status: 'CLOSED' })
        ).status,
      ).toBe(400);
      const tooMany = Array.from({ length: 6 }, (_, i) => ({
        title: `f${i}`,
        mimeType: 'application/pdf',
        dataBase64: 'JVBERi0=',
      }));
      expect(
        (
          await call('post', url, w.a.token)
            .set('Idempotency-Key', 'k-1')
            .send({ ...good, attachments: tooMany })
        ).status,
      ).toBe(400);
      const res = await call('post', url, w.a.token)
        .set('Idempotency-Key', 'k-1')
        .send(good);
      expect(res.status).toBe(404);
      expect(JSON.stringify(res.body)).toContain(
        'NPHIES_COMMUNICATION_NOT_FOUND',
      );
    });

    it('the inbox is empty for a clinic with no request, filters by status, and rejects an unknown filter', async () => {
      const url = `${API}/nphies/communications`;
      const r = await call('get', `${url}?status=OPEN`, w.a.token);
      expect(r.status).toBe(200);
      expect(r.body.data ?? r.body).toEqual([]);
      expect(
        (await call('get', `${url}?status=WHATEVER`, w.a.token)).status,
      ).toBe(400);
      expect((await call('get', `${url}/${unknown}`, w.a.token)).status).toBe(
        404,
      );
    });
  });

  describe('status check', () => {
    it("is 404 for a claim that is not this clinic's, whoever asks", async () => {
      const url = `${API}/nphies/claims/${unknown}/status-check`;
      expect((await call('post', url, w.a.token).send({})).status).toBe(404);
      expect((await call('post', url, w.b.token).send({})).status).toBe(404);
    });
  });

  describe('manual poll and STALLED', () => {
    it("only queues (202), refuses another clinic's profile, and is rate limited per clinic (429)", async () => {
      const url = `${API}/nphies/poll`;
      expect(
        (
          await call('post', url, w.a.token).send({
            providerProfileId: profileB,
          })
        ).status,
      ).toBe(404);
      expect(
        (
          await call('post', url, w.a.token).send({
            providerProfileId: 'not-a-uuid',
          })
        ).status,
      ).toBe(400);
      expect(
        (
          await call('post', url, w.a.token).send({
            providerProfileId: profileA,
            tenantId: w.a.tenantId,
          })
        ).status,
      ).toBe(400);
      const statuses: number[] = [];
      for (let i = 0; i < 6; i++) {
        statuses.push(
          (
            await call('post', url, w.a.token).send({
              providerProfileId: profileA,
            })
          ).status,
        );
      }
      expect(statuses.slice(0, 5)).toEqual([202, 202, 202, 202, 202]);
      expect(statuses[5]).toBe(429);
      // a different clinic is not limited by this one
      expect(
        (
          await call('post', url, w.b.token).send({
            providerProfileId: profileB,
          })
        ).status,
      ).toBe(202);
      // only a job was queued: identifiers only, and nothing was sent
      const jobs = await e2e.dataSource.query(
        `SELECT payload FROM outbox_jobs WHERE queue = 'nphies-poll' AND payload->>'tenantId' = $1`,
        [w.a.tenantId],
      );
      expect(jobs.length).toBe(5);
      for (const j of jobs)
        expect(Object.keys(j.payload).sort()).toEqual([
          'profileId',
          'tenantId',
          'trigger',
        ]);
    });

    it('lists STALLED items for nphies.settings.manage only, and a note or a focused poll of an unknown item is 404', async () => {
      const list = await call('get', `${API}/nphies/stalled`, w.a.token);
      expect(list.status).toBe(200);
      expect(list.body.data ?? list.body).toEqual([]);
      expect(
        (
          await call(
            'post',
            `${API}/nphies/stalled/claim/${unknown}/note`,
            w.a.token,
          ).send({ note: 'x' })
        ).status,
      ).toBe(404);
      expect(
        (
          await call(
            'post',
            `${API}/nphies/stalled/claim/${unknown}/note`,
            w.a.token,
          ).send({})
        ).status,
      ).toBe(400);
      expect(
        (
          await call(
            'post',
            `${API}/nphies/stalled/authorization/${unknown}/focused-poll`,
            w.a.token,
          ).send({})
        ).status,
      ).toBe(404);
      expect(
        (
          await call(
            'post',
            `${API}/nphies/stalled/claim/${unknown}/focused-poll`,
            submitOnly.token,
          ).send({})
        ).status,
      ).toBe(403);
    });
  });
});
