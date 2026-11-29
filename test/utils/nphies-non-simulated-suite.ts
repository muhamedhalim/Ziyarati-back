/**
 * Owner decision 3 (spec 020, Phase 3 close-out): eligibility transmission is restricted to the simulator. In an `oba`
 * or `production` process the start route answers 409 and creates NOTHING (no check, no message, no outbox job, no
 * evidence), through the real guards of the real AppModule. The caller sets `NPHIES_ENVIRONMENT` BEFORE requiring this
 * file (the configuration is validated when AppModule is imported). No connection to NPHIES is ever opened: the refusal
 * happens before a message is built, and the base URLs below are the reserved `.invalid` TLD.
 */
import request from 'supertest';
import { randomUUID } from 'node:crypto';

import { createE2eApp, authHeader, type E2eApp } from './whatsapp-e2e-app';
import { resetBillingMode, setPaidMode } from './subscription-e2e-fixtures';
import {
  API,
  seedNphiesWorld,
  teardownNphiesWorld,
  type NphiesWorld,
} from './nphies-e2e-fixtures';

export function describeNonSimulated(environment: 'oba' | 'production'): void {
  describe(`eligibility in a "${environment}" process stays closed (owner decision 3)`, () => {
    let e2e: E2eApp;
    let w: NphiesWorld;
    const http = () => request(e2e.app.getHttpServer());
    const rows = async (sql: string, params: unknown[]) =>
      (await e2e.dataSource.query(sql, params))[0].n as number;

    beforeAll(async () => {
      e2e = await createE2eApp();
      await setPaidMode(e2e);
      w = await seedNphiesWorld(e2e, environment);
    }, 120_000);

    afterAll(async () => {
      if (w) await teardownNphiesWorld(e2e, w);
      await resetBillingMode(e2e);
      await e2e.app.close();
    });

    it('answers 409 NPHIES_ELIGIBILITY_STATE for every purpose and creates nothing', async () => {
      const cov = await http()
        .post(`${API}/nphies/customers/${w.customerA}/coverages`)
        .set(...authHeader(w.a.token))
        .send({ payerId: w.payerId, memberId: w.memberIdA });
      expect(cov.status).toBe(201); // coverages are plain records and stay usable

      const bodies = [
        {
          customerId: w.customerA,
          coverageId: cov.body.id,
          purpose: 'validation',
        },
        {
          customerId: w.customerA,
          coverageId: cov.body.id,
          purpose: 'benefits',
        },
        { customerId: w.customerA, purpose: 'discovery', payerId: w.payerId },
      ];
      for (const body of bodies) {
        const res = await http()
          .post(`${API}/nphies/eligibility-checks`)
          .set(...authHeader(w.a.token))
          .set('Idempotency-Key', `e2e-${randomUUID()}`)
          .send(body);
        expect([body.purpose, res.status]).toEqual([body.purpose, 409]);
        expect(res.body?.context?.reason).toBe('NPHIES_ELIGIBILITY_STATE');
      }

      const t = w.a.tenantId;
      expect(
        await rows(
          `SELECT count(*)::int AS n FROM nphies_eligibility_checks WHERE "tenantId" = $1`,
          [t],
        ),
      ).toBe(0);
      expect(
        await rows(
          `SELECT count(*)::int AS n FROM nphies_messages WHERE "tenantId" = $1`,
          [t],
        ),
      ).toBe(0);
      expect(
        await rows(
          `SELECT count(*)::int AS n FROM nphies_exchange_evidence WHERE "tenantId" = $1`,
          [t],
        ),
      ).toBe(0);
      expect(
        await rows(
          `SELECT count(*)::int AS n FROM outbox_jobs WHERE payload->>'tenantId' = $1`,
          [t],
        ),
      ).toBe(0);
    });
  });
}
