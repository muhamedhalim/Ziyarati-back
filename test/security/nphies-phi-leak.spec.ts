/**
 * NPHIES spec 020, task T199 (SEC-CHK032, MT-CHK016, PRD-CHK009; Principle XCVIII): the PHI telemetry scan.
 *
 * Runs the simulated workflows (eligibility, claim submit, an error OperationOutcome that ECHOES the identifiers, a timeout)
 * with seeded synthetic identifiers on REAL Postgres and the SIMULATOR, then scans every telemetry surface for those values:
 * the application logs (including alerts, which are log events), the Prometheus metrics output (names AND labels), the
 * background job payloads, and the error responses. Zero occurrences are allowed.
 *
 * Synthetic data only. Needs a disposable PostgreSQL (DATABASE_URL), never the dev or production database.
 */
import { Logger } from '@nestjs/common';
import { randomUUID } from 'node:crypto';

import {
  ClaimHarness,
  type ClaimWorld,
} from '../../src/modules/nphies/test-support/claim-harness';
import { claimResponseBundle } from '../../src/modules/nphies/test-support/authorization-fixtures';
import { syntheticNationalId } from '../../src/modules/nphies/fhir/__fixtures__/synthetic-identifiers';

jest.setTimeout(120_000);

describe('NPHIES PHI telemetry scan (T199)', () => {
  const H = new ClaimHarness();
  let A: ClaimWorld;
  const logLines: string[] = [];
  const errorResponses: string[] = [];
  const spies: jest.SpyInstance[] = [];

  const NATIONAL_ID = syntheticNationalId(Number(`${Date.now()}`.slice(-7)));
  // the member id the harness gives the coverage of world tag `phi`
  const MEMBER_TAG = 'SYNTH-MEMBER-CL-phi-1234567';
  let phone = '';
  const secrets = (): string[] =>
    [NATIONAL_ID, MEMBER_TAG, phone, '1990-05-01'].filter(Boolean);

  const record = (...args: unknown[]) => {
    logLines.push(
      args
        .map((a) => (typeof a === 'string' ? a : JSON.stringify(a)))
        .join(' '),
    );
  };
  const capture = async (p: Promise<unknown>) => {
    try {
      await p;
    } catch (e: any) {
      errorResponses.push(
        JSON.stringify({
          message: e?.message,
          response: e?.response,
          publicContext: e?.publicContext,
          status: e?.status,
        }),
      );
    }
  };
  const hits = (text: string) => secrets().filter((s) => text.includes(s));

  beforeAll(async () => {
    await H.start();
    for (const m of [
      'log',
      'warn',
      'error',
      'debug',
      'verbose',
      'fatal',
    ] as const) {
      spies.push(
        jest
          .spyOn(Logger.prototype, m)
          .mockImplementation((...a: unknown[]) => {
            record(...a);
          }),
      );
    }
    for (const m of ['log', 'warn', 'error', 'debug'] as const) {
      spies.push(
        jest.spyOn(console, m).mockImplementation((...a: unknown[]) => {
          record(...a);
        }),
      );
    }
    A = await H.mkWorld('phi', NATIONAL_ID);
    const [c] = await H.ds.query(`SELECT phone FROM customers WHERE id = $1`, [
      A.customer,
    ]);
    phone = c.phone;

    const mkClaim = async () => {
      const appt = await H.appointment(A, 1);
      const { claim } = await H.claims.create(
        A.tenant,
        H.USER,
        {
          appointmentId: appt.id,
          coverageId: A.coverage,
          claimType: 'PROFESSIONAL',
          diagnosisCodeIds: [A.diagnosisId],
          practitionerIdentityIds: [A.practitioner],
        },
        randomUUID(),
      );
      return claim.id as string;
    };

    // 1. a complete claim
    const ok = await mkClaim();
    await H.claims.submit(A.tenant, H.USER, ok);
    H.gateway.script('claim-request', {
      kind: 'BODY',
      body: (h: string) =>
        claimResponseBundle(h, {
          forClaim: true,
          outcome: 'complete',
          decision: 'SYNTH-APPROVED',
          itemSequences: [1],
        } as never),
    });
    await H.driveMessage(A.tenant, (await H.messageOf(ok)).id);

    // 2. an error OperationOutcome whose diagnostics ECHO the identifiers
    const bad = await mkClaim();
    await H.claims.submit(A.tenant, H.USER, bad);
    H.gateway.script('claim-request', {
      kind: 'BODY',
      status: 400,
      body: () =>
        Buffer.from(
          JSON.stringify({
            resourceType: 'OperationOutcome',
            issue: [
              {
                severity: 'error',
                code: 'invalid',
                diagnostics: `Patient ${NATIONAL_ID} member ${MEMBER_TAG} phone ${phone} born 1990-05-01 not accepted`,
                details: { coding: [{ code: 'SYNTH-INVALID' }] },
              },
            ],
          }),
        ),
    });
    await H.driveMessage(A.tenant, (await H.messageOf(bad)).id);

    // 3. a timeout
    const slow = await mkClaim();
    await H.claims.submit(A.tenant, H.USER, slow);
    H.gateway.script('claim-request', { kind: 'NO_RESPONSE' });
    await capture(H.driveMessage(A.tenant, (await H.messageOf(slow)).id));

    // 4. refused calls: the error responses a client would see
    await capture(H.claims.submit(A.tenant, H.USER, ok)); // already submitted
    await capture(H.claims.get(A.tenant, randomUUID())); // unknown id
    await capture(H.claims.get(randomUUID(), ok)); // foreign tenant
  });

  afterAll(async () => {
    spies.forEach((s) => s.mockRestore());
    await H.stop();
  });

  it('the seeded values are real: the scan has something to find', () => {
    expect(secrets().length).toBeGreaterThanOrEqual(3);
    expect(hits(`x ${NATIONAL_ID} y`)).toContain(NATIONAL_ID);
  });

  it('logs and alerts hold no seeded identifier', () => {
    expect(logLines.length).toBeGreaterThan(0);
    expect(hits(logLines.join('\n'))).toEqual([]);
  });

  it('metric names and labels hold no seeded identifier', async () => {
    const text = await H.metrics.registry.metrics();
    expect(text).toContain('nphies_messages_total');
    expect(hits(text)).toEqual([]);
  });

  it('background job payloads hold no seeded identifier', async () => {
    const rows: Array<{ p: string }> = await H.ds.query(
      `SELECT row_to_json(j)::text AS p FROM outbox_jobs j WHERE j.payload->>'tenantId' = $1`,
      [A.tenant],
    );
    expect(hits(rows.map((r) => r.p).join('\n'))).toEqual([]);
  });

  it('error responses hold no seeded identifier', () => {
    expect(errorResponses.length).toBeGreaterThan(0);
    expect(hits(errorResponses.join('\n'))).toEqual([]);
  });

  it('message events (the operational trail) hold no seeded identifier', async () => {
    const rows: Array<{ p: string }> = await H.ds.query(
      `SELECT row_to_json(e)::text AS p FROM nphies_message_events e WHERE e."tenantId" = $1`,
      [A.tenant],
    );
    expect(rows.length).toBeGreaterThan(0);
    expect(hits(rows.map((r) => r.p).join('\n'))).toEqual([]);
  });
});
