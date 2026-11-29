/**
 * NPHIES spec 020, F-P3-07: what the scheduled sweep does to real rows. REAL Postgres and the SIMULATOR only.
 * Synthetic data; nothing leaves the process and everything created is removed. Needs a migrated Postgres reachable
 * through `SeedDataSource` (`DATABASE_URL`). The schedule and the cross-instance lock are pinned by
 * `test/integration/nphies-sweep-scheduler.int-spec.ts` (real Redis) and the processor spec.
 *
 * The "worker" below is the real chain without the queue: sweep -> outbox row -> `NphiesTransmitService.transmit`
 * with the identifiers of that row, advancing a clock one minute per tick (the cron cadence).
 */
import { createHash, randomBytes, randomUUID } from 'node:crypto';

import { ConfigService } from '@nestjs/config';
import type { DataSource } from 'typeorm';

import { EncryptionService } from '../../../common/crypto/encryption.service';
import { AuditLog } from '../../../entities/Auth&RBAC/AuditLog';
import { NphiesProviderCredential } from '../../../entities/Nphies/NphiesProviderCredential';
import { NphiesProviderProfile } from '../../../entities/Nphies/NphiesProviderProfile';
import { SeedDataSource } from '../../../seed/data-source';
import { ActivityAuditService } from '../../activity-log/activity-audit.service';
import { NphiesCredentialService } from '../config/credential.service';
import { NphiesProviderProfileService } from '../config/provider-profile.service';
import { CoverageService } from '../coverage/coverage.service';
import { EligibilityService } from '../coverage/eligibility.service';
import {
  deleteTenantRows,
  removeSyntheticNphiesRows,
} from '../test-support/nphies-test-cleanup';
import { NphiesGatewayFactory } from '../transport/nphies-gateway.factory';
import { SimulatedNphiesGateway } from '../transport/simulated-nphies.gateway';
import { TransmitGuardService } from '../transport/transmit-guard';
import { NphiesEvidenceCipher } from './nphies-evidence-cipher.service';
import {
  NphiesLedgerService,
  deterministicGuid,
} from './nphies-ledger.service';
import { NphiesMaintenanceService } from './nphies-maintenance.service';
import { NphiesTransmitService } from './nphies-transmit.service';
import { DEFAULT_RESEND_CONFIG } from './resend-policy';

const sha256 = (b: Buffer | string) =>
  createHash('sha256').update(b).digest('hex');

interface World {
  tenantId: string;
  payerId: string;
  customerId: string;
}

describe('NPHIES outcome-unknown sweep against real rows (real Postgres + simulator)', () => {
  let ds: DataSource;
  let ledger: NphiesLedgerService;
  let gateway: SimulatedNphiesGateway;
  let transmit: NphiesTransmitService;
  let transmitDisabled: NphiesTransmitService;
  let maintenance: NphiesMaintenanceService;
  let maintenanceDenied: NphiesMaintenanceService;
  let eligibility: EligibilityService;
  let coverages: CoverageService;
  const suffix = randomUUID().slice(0, 8);
  const tenantIds: string[] = [];
  const customerIds: string[] = [];
  const payerIds: string[] = [];
  let USER = '';
  let A: World;
  let B: World;

  const t0 = new Date('2026-12-02T10:00:00.000Z');
  const at = (seconds: number) => new Date(t0.getTime() + seconds * 1000);
  const msgRow = async (id: string) =>
    (await ds.query(`SELECT * FROM nphies_messages WHERE id = $1`, [id]))[0];
  /**
   * The RESEND jobs the sweep produced for a message (keys end in a slot). The initial job (`nphies-tx-<id>-1`) is the
   * check-start's, handled by the outbound worker, and is not part of what these tests assert.
   */
  const outboxFor = (messageId: string) =>
    ds.query(
      `SELECT dedupe_key, payload FROM outbox_jobs WHERE payload->>'messageId' = $1 AND dedupe_key ~ '-s[0-9]+$' ORDER BY dedupe_key`,
      [messageId],
    );
  const events = (messageId: string) =>
    ds.query(
      `SELECT from_state, to_state, reason_code FROM nphies_message_events WHERE message_id = $1 ORDER BY event_at, id`,
      [messageId],
    );
  const timeoutKey = (w: World, key: string) =>
    gateway.setScenario(
      deterministicGuid(w.tenantId, `eligibility:${key}`),
      'timeout',
    );

  /** A new eligibility check = a new frozen READY message for that tenant. */
  const newMessage = async (w: World, scenario: 'timeout' | 'default') => {
    const key = `sweep-${randomUUID()}`;
    if (scenario === 'timeout') timeoutKey(w, key);
    const coverage = await coverages.create(w.tenantId, USER, w.customerId, {
      payerId: w.payerId,
      memberId: `SYNTH-SWEEP-${randomUUID().slice(0, 8)}`,
    });
    const { check } = await eligibility.start(
      w.tenantId,
      USER,
      {
        customerId: w.customerId,
        coverageId: coverage.id,
        purpose: 'validation',
      },
      key,
    );
    const [row] = await ds.query(
      `SELECT outbound_message_id FROM nphies_eligibility_checks WHERE id = $1`,
      [check.id],
    );
    return row.outbound_message_id as string;
  };

  /** One cron tick followed by the worker handling every job the sweep produced; returns what it did. */
  const processed = new Set<string>();
  const tick = async (now: Date, svc = maintenance) => {
    const report = await svc.sweep(now);
    const jobs: Array<{ dedupe_key: string; payload: any }> = await ds.query(
      `SELECT dedupe_key, payload FROM outbox_jobs WHERE payload->>'tenantId' = ANY($1) AND job_name = 'nphies.transmit' ORDER BY id`,
      [[A.tenantId, B.tenantId]],
    );
    const outcomes: Array<{ key: string; out: any }> = [];
    for (const j of jobs) {
      if (processed.has(j.dedupe_key)) continue;
      processed.add(j.dedupe_key);
      if (!/-s\d+$/.test(j.dedupe_key)) continue; // the initial job is not the sweep's
      outcomes.push({
        key: j.dedupe_key,
        out: await transmit.transmit(
          j.payload.tenantId,
          j.payload.messageId,
          now,
        ),
      });
    }
    return { report, outcomes };
  };

  const seedWorld = async (label: string): Promise<World> => {
    const slug = `nphies-sweep-${label}-${randomUUID().slice(0, 8)}`;
    const [t] = await ds.query(
      `INSERT INTO tenants (name, slug, contact_email, approval_status, is_active, created_at)
       VALUES ($1, $2, $3, 'APPROVED', true, now() at time zone 'utc') RETURNING id`,
      [`NPHIES sweep ${label}`, slug, `${slug}@example.test`],
    );
    tenantIds.push(t.id);
    const [profile] = await ds.query(
      `INSERT INTO nphies_provider_profiles ("tenantId", "branchId", environment, licence_system, licence_value, display_name, branch_enabled)
       VALUES ($1, NULL, 'simulated', 'https://example.invalid/sys', $2, 'Synthetic', true) RETURNING id`,
      [t.id, `SWEEP-${randomUUID().slice(0, 10)}`],
    );
    const [p] = await ds.query(
      `INSERT INTO nphies_payers (environment, licence_system, licence_value, name_en, kind)
       VALUES ('simulated', 'https://example.invalid/sys', $1, 'Synthetic payer', 'HIC') RETURNING id`,
      [`SWEEP-PAYER-${randomUUID().slice(0, 8)}`],
    );
    payerIds.push(p.id);
    await ds.query(
      `INSERT INTO nphies_tenant_payers ("tenantId", provider_profile_id, payer_id) VALUES ($1, $2, $3)`,
      [t.id, profile.id, p.id],
    );
    const [c] = await ds.query(
      `INSERT INTO customers ("tenantId", phone, national_id, national_id_type) VALUES ($1, $2, 'SYNTH-IDENTITY-3000000003', 'NATIONAL_ID') RETURNING id`,
      [
        t.id,
        `+9665${randomUUID().replace(/\D/g, '').padEnd(8, '1').slice(0, 8)}`,
      ],
    );
    customerIds.push(c.id);
    return { tenantId: t.id, payerId: p.id, customerId: c.id };
  };

  beforeAll(async () => {
    ds = await SeedDataSource.initialize();
    const encryption = new EncryptionService(
      new ConfigService({
        CREDENTIALS_ENCRYPTION_KEY: randomBytes(32).toString('base64'),
      }),
    );
    encryption.onModuleInit();
    ledger = new NphiesLedgerService(
      ds,
      new NphiesEvidenceCipher(
        new ConfigService({
          NPHIES_EVIDENCE_LOCAL_KEK: randomBytes(32).toString('base64'),
        }),
        ds,
        encryption,
      ),
    );
    gateway = new SimulatedNphiesGateway();
    const audit = new ActivityAuditService(ds.getRepository(AuditLog));
    const credentials = new NphiesCredentialService(
      ds.getRepository(NphiesProviderCredential),
      ds.getRepository(NphiesProviderProfile),
      encryption,
      audit,
      ds,
    );
    const settings = { environment: 'simulated' as const, nodeEnv: 'test' };
    const guardWith = (allowed: boolean) =>
      new TransmitGuardService(
        ds.getRepository(NphiesProviderProfile),
        ds.getRepository(NphiesProviderCredential),
        { resolve: async () => ({ allowed }) } as any,
        { isGranted: async () => true } as any,
        settings,
      );
    const guard = guardWith(true);
    const factory = new NphiesGatewayFactory([gateway], settings);
    const resend = { ...DEFAULT_RESEND_CONFIG, maxResends: 3 };
    transmit = new NphiesTransmitService(
      ledger,
      guard,
      factory,
      credentials,
      resend,
      5000,
    );
    // a process where transmission is switched off: no gateway is bound
    transmitDisabled = new NphiesTransmitService(
      ledger,
      guard,
      new NphiesGatewayFactory([], {
        environment: 'disabled',
        nodeEnv: 'test',
      }),
      credentials,
      resend,
      5000,
    );
    maintenance = new NphiesMaintenanceService(
      ds,
      ledger,
      guard,
      credentials,
      resend,
    );
    // a tenant whose entitlement is off: the guard refuses it
    maintenanceDenied = new NphiesMaintenanceService(
      ds,
      ledger,
      guardWith(false),
      credentials,
      resend,
    );
    eligibility = new EligibilityService(
      ds,
      ledger,
      new NphiesProviderProfileService(
        ds.getRepository(NphiesProviderProfile),
        audit,
      ),
      factory,
      audit,
    );
    coverages = new CoverageService(
      ds,
      {
        blindIndex: (t: string, v: string) => `bidx:${t.slice(0, 4)}:${v}`,
      } as any,
      { record: jest.fn(async () => undefined) } as any,
    );
    const [u] = await ds.query(
      `INSERT INTO users (email, full_name, is_active) VALUES ($1, 'NPHIES sweep tester', true) RETURNING id`,
      [`nphies-sweep-user-${suffix}@example.test`],
    );
    USER = u.id;
  });

  // a fresh pair of tenants per test: rows left by one test are never swept into the next test's assertions
  beforeEach(async () => {
    gateway.reset();
    A = await seedWorld('a');
    B = await seedWorld('b');
  });

  afterAll(async () => {
    await removeSyntheticNphiesRows(ds, async (m) => {
      await m.query(
        `DELETE FROM outbox_jobs WHERE payload->>'tenantId' = ANY($1)`,
        [tenantIds],
      );
      await deleteTenantRows(
        m,
        [
          'nphies_eligibility_checks',
          'insurance_coverages',
          'nphies_message_events',
          'nphies_exchange_evidence',
          'nphies_messages',
          'nphies_tenant_payers',
          'nphies_provider_credentials',
          'nphies_provider_profiles',
        ],
        tenantIds,
      );
      await m.query(`DELETE FROM customers WHERE id = ANY($1)`, [customerIds]);
      await m.query(`DELETE FROM nphies_payers WHERE id = ANY($1)`, [payerIds]);
      await m.query(`DELETE FROM audit_logs WHERE "tenantId" = ANY($1)`, [
        tenantIds,
      ]);
      await m.query(`DELETE FROM users WHERE id = $1`, [USER]);
      await m.query(`DELETE FROM tenants WHERE id = ANY($1)`, [tenantIds]);
      await m.query(
        `DELETE FROM data_encryption_keys WHERE purpose = 'nphies-evidence'`,
      );
    });
    await ds.destroy();
  });

  // ---------------------------------------------------------------- 5 + 7 + 8
  it('scheduled ticks drive an unknown outcome through 1 initial + 3 retries at the policy times, with one identity and identical bytes, then STALLED', async () => {
    const messageId = await newMessage(A, 'timeout');
    const before = await msgRow(messageId);
    const frozen = await ledger.loadRequestBytes(A.tenantId, messageId);
    const spy = jest.spyOn(gateway, 'transmit');
    try {
      // the initial attempt is made by the outbound worker, not by the sweep
      expect(await transmit.transmit(A.tenantId, messageId, t0)).toEqual({
        result: 'SENT',
        state: 'OUTCOME_UNKNOWN',
      });
      const sentAt: number[] = [0];
      // one tick per minute for 15 minutes: the cron cadence
      for (let minute = 1; minute <= 15; minute++) {
        const { outcomes } = await tick(at(minute * 60));
        for (const o of outcomes) {
          if (o.out.result === 'SENT') sentAt.push(minute * 60);
        }
      }
      // attempt 2 at the first tick after +30 s, attempt 3 after a further 60 s, attempt 4 after a further 120 s
      expect(sentAt).toEqual([0, 60, 120, 240]);
      expect(spy.mock.calls).toHaveLength(4);

      const after = await msgRow(messageId);
      expect(after.state).toBe('STALLED');
      expect(after.attempt_count).toBe(4);
      expect(after.next_attempt_at).toBeNull();
      // no fifth job was ever produced, and STALLED stayed terminal through the remaining ticks
      const keys = (await outboxFor(messageId)).map((r: any) => r.dedupe_key);
      expect(keys.some((k: string) => /:5:s\d+$/.test(k))).toBe(false);
      expect(keys).toHaveLength(3); // attempts 2, 3, 4

      // identity: same message, same Bundle.id and MessageHeader.id, identical bytes on all four sends
      const bodies = spy.mock.calls.map((c) => c[0].body as Buffer);
      expect(new Set(bodies.map(sha256))).toEqual(
        new Set([before.request_sha256]),
      );
      expect(bodies.every((b) => b.equals(frozen))).toBe(true);
      expect(new Set(spy.mock.calls.map((c) => c[0].messageId))).toEqual(
        new Set([messageId]),
      );
      for (const b of bodies) {
        const doc = JSON.parse(b.toString('utf8'));
        expect(doc.id).toBe(before.bundle_id);
        expect(doc.entry[0].resource.id).toBe(before.message_header_id);
      }
      expect(after.bundle_id).toBe(before.bundle_id);
      expect(after.message_header_id).toBe(before.message_header_id);
      expect(after.request_sha256).toBe(before.request_sha256);
      // no replacement message was ever created for this check's tenant+key
      const [{ n }] = await ds.query(
        `SELECT count(*)::int AS n FROM nphies_messages WHERE "tenantId" = $1 AND bundle_id = $2`,
        [A.tenantId, before.bundle_id],
      );
      expect(n).toBe(1);
      expect((await events(messageId)).at(-1)).toMatchObject({
        to_state: 'STALLED',
        reason_code: 'RESEND_BOUND_EXHAUSTED',
      });
    } finally {
      spy.mockRestore();
    }
  });

  it('an eligible OUTCOME_UNKNOWN message is processed and delivered once the answer is readable', async () => {
    const messageId = await newMessage(A, 'timeout');
    await transmit.transmit(A.tenantId, messageId, t0);
    gateway.reset(); // the payer answers on the next try
    const { outcomes } = await tick(at(60));
    expect(outcomes).toHaveLength(1);
    expect(outcomes[0].out.result).toBe('SENT');
    const row = await msgRow(messageId);
    expect(row.attempt_count).toBe(2);
    expect(row.state).not.toBe('STALLED');
    expect(row.state).not.toBe('SENDING');
    expect(row.state).not.toBe('OUTCOME_UNKNOWN');
  });

  // ---------------------------------------------------------------- 6 + 7
  describe('what is never transmitted, and never costs budget', () => {
    it('terminal messages (DELIVERED, STALLED) are neither swept nor transmitted', async () => {
      const delivered = await newMessage(A, 'default');
      expect((await transmit.transmit(A.tenantId, delivered, t0)).result).toBe(
        'SENT',
      );
      const stalled = await newMessage(A, 'timeout');
      const noRetry = new NphiesTransmitService(
        ledger,
        (transmit as any).guard,
        (transmit as any).gateways,
        (transmit as any).credentials,
        { ...DEFAULT_RESEND_CONFIG, maxResends: 0 },
        5000,
      );
      await noRetry.transmit(A.tenantId, stalled, t0);
      expect((await msgRow(stalled)).state).toBe('STALLED');

      const spy = jest.spyOn(gateway, 'transmit');
      try {
        const { report, outcomes } = await tick(at(3600));
        expect(outcomes).toHaveLength(0);
        expect((await msgRow(delivered)).state).not.toBe('OUTCOME_UNKNOWN');
        for (const id of [delivered, stalled]) {
          expect(await outboxFor(id)).toHaveLength(0);
          expect(await transmit.transmit(A.tenantId, id, at(7200))).toEqual({
            result: 'SKIPPED',
            reason: 'NOT_CLAIMABLE',
          });
          expect((await msgRow(id)).attempt_count).toBe(1);
        }
        expect(spy).not.toHaveBeenCalled();
        expect(report.credentialsWiped).toBeGreaterThanOrEqual(0);
      } finally {
        spy.mockRestore();
      }
    });

    it('a stale or early job for a message whose backoff has not passed sends nothing and writes nothing', async () => {
      const messageId = await newMessage(A, 'timeout');
      await transmit.transmit(A.tenantId, messageId, t0); // next attempt due at +30 s
      const row = await msgRow(messageId);
      const eventsBefore = await events(messageId);
      const spy = jest.spyOn(gateway, 'transmit');
      try {
        expect(await transmit.transmit(A.tenantId, messageId, at(10))).toEqual({
          result: 'SKIPPED',
          reason: 'NOT_DUE',
        });
        expect(spy).not.toHaveBeenCalled();
        const same = await msgRow(messageId);
        expect(same.attempt_count).toBe(row.attempt_count);
        expect(same.state).toBe('OUTCOME_UNKNOWN');
        expect(new Date(same.next_attempt_at).getTime()).toBe(
          new Date(row.next_attempt_at).getTime(),
        );
        expect(await events(messageId)).toEqual(eventsBefore);
      } finally {
        spy.mockRestore();
      }
    });

    it('an OUTCOME_UNKNOWN row with no scheduled resend is not sent by a stray job', async () => {
      const messageId = await newMessage(A, 'timeout');
      await transmit.transmit(A.tenantId, messageId, t0);
      await ds.query(
        `UPDATE nphies_messages SET next_attempt_at = NULL WHERE id = $1`,
        [messageId],
      );
      const spy = jest.spyOn(gateway, 'transmit');
      try {
        expect(
          await transmit.transmit(A.tenantId, messageId, at(9999)),
        ).toEqual({
          result: 'SKIPPED',
          reason: 'NOT_DUE',
        });
        expect(spy).not.toHaveBeenCalled();
        expect((await msgRow(messageId)).attempt_count).toBe(1);
      } finally {
        spy.mockRestore();
      }
    });

    it('disabled transmission is a recorded hold: no gateway call, no attempt, no budget spent, state kept', async () => {
      const messageId = await newMessage(A, 'timeout');
      await transmit.transmit(A.tenantId, messageId, t0);
      const row = await msgRow(messageId);
      const spy = jest.spyOn(gateway, 'transmit');
      try {
        for (let i = 0; i < 5; i++) {
          expect(
            await transmitDisabled.transmit(A.tenantId, messageId, at(600 + i)),
          ).toEqual({ result: 'HELD', reason: 'TRANSMISSION_DISABLED' });
        }
        expect(spy).not.toHaveBeenCalled();
        const same = await msgRow(messageId);
        expect(same.attempt_count).toBe(row.attempt_count);
        expect(same.state).toBe('OUTCOME_UNKNOWN');
        // and when transmission comes back the full budget is still there: attempts 2, 3, 4 remain
        const sentAt: number[] = [];
        for (let minute = 20; minute <= 40; minute++) {
          const { outcomes } = await tick(at(minute * 60));
          outcomes.forEach(
            (o) => o.out.result === 'SENT' && sentAt.push(minute),
          );
        }
        expect(sentAt).toHaveLength(3);
        expect((await msgRow(messageId)).attempt_count).toBe(4);
      } finally {
        spy.mockRestore();
      }
    });

    it('a tenant the guard refuses (entitlement off) is counted as held and gets no job', async () => {
      const messageId = await newMessage(A, 'timeout');
      await transmit.transmit(A.tenantId, messageId, t0);
      const report = await maintenanceDenied.sweep(at(120));
      expect(report.heldStillBlocked).toBeGreaterThanOrEqual(1);
      expect(report.enqueued).toBe(0);
      expect(await outboxFor(messageId)).toHaveLength(0);
      expect((await msgRow(messageId)).attempt_count).toBe(1);
    });

    it('a budget already spent (crash during the last attempt) is stalled by the sweep and never sent a fifth time', async () => {
      const messageId = await newMessage(A, 'timeout');
      // attempts 1-3 fail in the ordinary way
      await transmit.transmit(A.tenantId, messageId, t0);
      await transmit.transmit(A.tenantId, messageId, at(60));
      await transmit.transmit(A.tenantId, messageId, at(180));
      // attempt 4 is claimed and the process dies before it records a result
      await ledger.claimForSending(A.tenantId, messageId);
      expect((await msgRow(messageId)).attempt_count).toBe(4);
      expect(
        await ledger.recoverStuckSending(
          new Date(Date.now() + 60_000),
          at(300),
        ),
      ).toBeGreaterThanOrEqual(1);
      expect((await msgRow(messageId)).state).toBe('OUTCOME_UNKNOWN');

      const spy = jest.spyOn(gateway, 'transmit');
      try {
        // a stray job cannot send it
        expect(
          await transmit.transmit(A.tenantId, messageId, at(9000)),
        ).toEqual({
          result: 'SKIPPED',
          reason: 'RETRY_BUDGET_SPENT',
        });
        // the sweep finishes it instead of looping on it forever
        const report = await maintenance.sweep(at(9000));
        expect(report.stalledBudgetSpent).toBeGreaterThanOrEqual(1);
        expect(spy).not.toHaveBeenCalled();
        const row = await msgRow(messageId);
        expect(row.state).toBe('STALLED');
        expect(row.attempt_count).toBe(4);
        expect(
          (await outboxFor(messageId)).some((r: any) =>
            /-5-s/.test(r.dedupe_key),
          ),
        ).toBe(false);
        expect((await events(messageId)).at(-1)).toMatchObject({
          to_state: 'STALLED',
          reason_code: 'RESEND_BOUND_EXHAUSTED',
        });
      } finally {
        spy.mockRestore();
      }
    });
  });

  // ---------------------------------------------------------------- 9
  it("tenants stay separate: each job carries its own tenant, and a job cannot reach another tenant's message", async () => {
    const mA = await newMessage(A, 'timeout');
    const mB = await newMessage(B, 'timeout');
    await transmit.transmit(A.tenantId, mA, t0);
    await transmit.transmit(B.tenantId, mB, t0);
    const spy = jest.spyOn(gateway, 'transmit');
    try {
      // the wrong tenant with the right message id: not found, nothing sent, nothing changed
      expect(await transmit.transmit(B.tenantId, mA, at(600))).toEqual({
        result: 'SKIPPED',
        reason: 'NOT_FOUND',
      });
      expect(await transmit.transmit(A.tenantId, mB, at(600))).toEqual({
        result: 'SKIPPED',
        reason: 'NOT_FOUND',
      });
      expect(spy).not.toHaveBeenCalled();
      expect((await msgRow(mA)).attempt_count).toBe(1);
      expect((await msgRow(mB)).attempt_count).toBe(1);

      const { report } = await tick(at(120));
      expect(report.enqueued).toBeGreaterThanOrEqual(2);
      const jobsA = await outboxFor(mA);
      const jobsB = await outboxFor(mB);
      expect(jobsA.map((j: any) => j.payload.tenantId)).toEqual([A.tenantId]);
      expect(jobsB.map((j: any) => j.payload.tenantId)).toEqual([B.tenantId]);
      expect(new Set(spy.mock.calls.map((c) => c[0].messageId))).toEqual(
        new Set([mA, mB]),
      );
      // the ids in a job are identifiers only
      for (const j of [...jobsA, ...jobsB]) {
        expect(Object.keys(j.payload).sort()).toEqual([
          'correlationId',
          'messageId',
          'tenantId',
        ]);
      }
    } finally {
      spy.mockRestore();
    }
  });

  // ---------------------------------------------------------------- 10
  it('worker restart and recovery: a message stuck in SENDING is recovered with its frozen bytes, a restarted or concurrent sweep adds no duplicate job', async () => {
    const messageId = await newMessage(A, 'timeout');
    const bytes = await ledger.loadRequestBytes(A.tenantId, messageId);
    const before = await msgRow(messageId);
    await ledger.claimForSending(A.tenantId, messageId); // the worker dies mid-send
    expect((await msgRow(messageId)).state).toBe('SENDING');

    // a new worker starts; its sweep is run by two instances at the same moment
    const restarted = new NphiesMaintenanceService(
      ds,
      ledger,
      (maintenance as any).guard,
      (maintenance as any).credentials,
    );
    const now = new Date(Date.now() + 11 * 60_000); // past the 10-minute stuck bound
    await Promise.all([maintenance.sweep(now), restarted.sweep(now)]);
    const recovered = await msgRow(messageId);
    expect(recovered.state).toBe('OUTCOME_UNKNOWN');
    expect(recovered.attempt_count).toBe(1); // the crashed attempt counts
    expect(recovered.request_sha256).toBe(before.request_sha256);
    expect(
      (await ledger.loadRequestBytes(A.tenantId, messageId)).equals(bytes),
    ).toBe(true);
    const steps = (await events(messageId)).map(
      (e: any) => `${e.from_state}>${e.to_state}`,
    );
    expect(
      steps.filter((s: string) => s === 'SENDING>OUTCOME_UNKNOWN'),
    ).toHaveLength(1);

    // the next ticks (old and new worker alike) produce exactly one job per attempt and slot
    const later = new Date(recovered.next_attempt_at.getTime() + 1000);
    await Promise.all([
      maintenance.sweep(later),
      restarted.sweep(later),
      maintenance.sweep(later),
    ]);
    const keys = (await outboxFor(messageId)).map((r: any) => r.dedupe_key);
    expect(keys).toHaveLength(1);
    expect(keys[0]).toMatch(new RegExp(`^nphies-tx-${messageId}-2-s\\d+$`));
    // BullMQ refuses a custom job id containing a colon ("Custom Id cannot contain :"), so a key with one is never relayed.
    expect(keys[0]).not.toContain(':');

    const spy = jest.spyOn(gateway, 'transmit');
    try {
      const out = await transmit.transmit(A.tenantId, messageId, later);
      expect(out.result).toBe('SENT');
      expect(sha256(spy.mock.calls[0][0].body as Buffer)).toBe(
        before.request_sha256,
      );
      expect((await msgRow(messageId)).attempt_count).toBe(2);
    } finally {
      spy.mockRestore();
    }
  });

  it('a sweep whose lock is lost stops without error and leaves the remaining rows for the next run', async () => {
    const m1 = await newMessage(A, 'timeout');
    const m2 = await newMessage(A, 'timeout');
    await transmit.transmit(A.tenantId, m1, t0);
    await transmit.transmit(A.tenantId, m2, t0);
    let calls = 0;
    const lost = await maintenance.sweep(at(120), {
      keepAlive: async () => ++calls <= 1, // the lock is gone before the second row
    });
    expect(lost.lockLost).toBe(true);
    const next = await maintenance.sweep(at(121));
    expect(next.lockLost).toBeUndefined();
    const total = (await outboxFor(m1)).length + (await outboxFor(m2)).length;
    expect(total).toBe(2); // each row got exactly one job, across the two runs
  });

  it('the sweep report and the log line carry counts only (no identifiers, no PHI)', async () => {
    const messageId = await newMessage(A, 'timeout');
    await transmit.transmit(A.tenantId, messageId, t0);
    const logger = (maintenance as any).logger;
    const log = jest.spyOn(logger, 'log').mockImplementation(() => undefined);
    try {
      const report = await maintenance.sweep(at(300));
      const line = String(log.mock.calls.at(-1)?.[0]);
      expect(Object.keys(JSON.parse(line)).sort()).toEqual(
        Object.keys(report).sort(),
      );
      for (const v of Object.values(JSON.parse(line)))
        expect(typeof v).toBe('number');
      for (const secret of [messageId, A.tenantId, B.tenantId, 'SYNTH-']) {
        expect(line).not.toContain(secret);
      }
    } finally {
      log.mockRestore();
    }
  });
});
