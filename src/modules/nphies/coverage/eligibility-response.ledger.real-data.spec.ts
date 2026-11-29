/**
 * NPHIES spec 020, Phase 3 acceptance close-out: parser to ledger, retry semantics, manual-verification namespace.
 * REAL Postgres and the SIMULATOR only. Synthetic data; nothing leaves the process and everything created is removed.
 * Needs a migrated Postgres reachable through `SeedDataSource` (`DATABASE_URL`).
 *
 *   1. every fixture of `eligibility-response-fixtures.ts` (final, partial, missing, unknown) goes through the real
 *      classifier, the real ledger and the real parser, and the check, the message, the coverage and the stored original
 *      response are asserted;
 *   2. retry semantics: initial attempt vs retries, total transmission count, stable ids, identical bytes (SHA-256),
 *      the backoff stored with each unknown outcome, the sweep, the final STALLED behaviour;
 *   3. the manual-verification note: its own validated key, no other flag touched, audited, never a status change.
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
import { classifyResponse } from '../fhir/response-classifier';
import { NphiesEvidenceCipher } from '../messaging/nphies-evidence-cipher.service';
import {
  NphiesLedgerService,
  deterministicGuid,
} from '../messaging/nphies-ledger.service';
import { NphiesMaintenanceService } from '../messaging/nphies-maintenance.service';
import { NphiesTransmitService } from '../messaging/nphies-transmit.service';
import {
  DEFAULT_RESEND_CONFIG,
  resendDelayMs,
} from '../messaging/resend-policy';
import {
  ELIGIBILITY_RESPONSE_FIXTURES,
  type EligibilityFixture,
} from '../test-support/eligibility-response-fixtures';
import {
  deleteTenantRows,
  removeSyntheticNphiesRows,
} from '../test-support/nphies-test-cleanup';
import { NphiesGatewayFactory } from '../transport/nphies-gateway.factory';
import { SimulatedNphiesGateway } from '../transport/simulated-nphies.gateway';
import { TransmitGuardService } from '../transport/transmit-guard';
import { CoverageService } from './coverage.service';
import {
  EligibilityService,
  MANUAL_VERIFICATION_FLAG,
  readManualVerification,
} from './eligibility.service';

const sha256 = (b: Buffer | string) =>
  createHash('sha256').update(b).digest('hex');

describe('NPHIES eligibility: parser to ledger, retry semantics, manual note (real Postgres + simulator)', () => {
  let ds: DataSource;
  let ledger: NphiesLedgerService;
  let gateway: SimulatedNphiesGateway;
  let transmit: NphiesTransmitService;
  let transmitNoRetry: NphiesTransmitService;
  let maintenance: NphiesMaintenanceService;
  let eligibility: EligibilityService;
  let coverages: CoverageService;
  const suffix = randomUUID().slice(0, 8);
  const tenantIds: string[] = [];
  const customerIds: string[] = [];
  const payerIds: string[] = [];
  let tenantA = '';
  let payerA = '';
  let customerA = '';
  let USER = '';

  const phone = () =>
    `+9665${randomUUID().replace(/\D/g, '').padEnd(8, '1').slice(0, 8)}`;
  const msgRow = async (id: string) =>
    (await ds.query(`SELECT * FROM nphies_messages WHERE id = $1`, [id]))[0];
  const messageIdOf = async (checkId: string): Promise<string> =>
    (
      await ds.query(
        `SELECT outbound_message_id FROM nphies_eligibility_checks WHERE id = $1`,
        [checkId],
      )
    )[0].outbound_message_id;
  const reason = async (p: Promise<unknown>) => {
    try {
      await p;
      return 'OK';
    } catch (e: any) {
      return (
        e?.publicContext?.reason ??
        e?.response?.publicContext?.reason ??
        e?.message ??
        'ERR'
      );
    }
  };
  const newCoverage = async (tag: string) =>
    (
      await coverages.create(tenantA, USER, customerA, {
        payerId: payerA,
        memberId: `SYNTH-${tag}-${randomUUID().slice(0, 8)}`,
      })
    ).id;
  const start = (key: string, coverageId: string) =>
    eligibility.start(
      tenantA,
      USER,
      { customerId: customerA, coverageId, purpose: 'validation' },
      key,
    );

  /** Records one response exactly as the worker does: claim, classify, record, mirror on the check. */
  const deliver = async (checkId: string, fx: EligibilityFixture) => {
    const messageId = await messageIdOf(checkId);
    const m = await msgRow(messageId);
    const body = fx.body(m.message_header_id);
    await ledger.claimForSending(tenantA, messageId);
    const classified = classifyResponse({
      kind: 'HTTP',
      status: fx.httpStatus,
      body,
    });
    const state = await ledger.recordTransportResult(
      tenantA,
      messageId,
      classified,
      body,
      null,
    );
    await eligibility.applyOutcomeForMessage(tenantA, messageId);
    return { messageId, body, state };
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
    const guard = new TransmitGuardService(
      ds.getRepository(NphiesProviderProfile),
      ds.getRepository(NphiesProviderCredential),
      { resolve: async () => ({ allowed: true }) } as any,
      { isGranted: async () => true } as any,
      settings,
    );
    const factory = new NphiesGatewayFactory([gateway], settings);
    transmit = new NphiesTransmitService(
      ledger,
      guard,
      factory,
      credentials,
      { ...DEFAULT_RESEND_CONFIG, maxResends: 3 },
      5000,
    );
    transmitNoRetry = new NphiesTransmitService(
      ledger,
      guard,
      factory,
      credentials,
      { ...DEFAULT_RESEND_CONFIG, maxResends: 0 },
      5000,
    );
    maintenance = new NphiesMaintenanceService(ds, ledger, guard, credentials);
    const profiles = new NphiesProviderProfileService(
      ds.getRepository(NphiesProviderProfile),
      audit,
    );
    eligibility = new EligibilityService(ds, ledger, profiles, factory, audit);
    coverages = new CoverageService(
      ds,
      {
        blindIndex: (t: string, v: string) => `bidx:${t.slice(0, 4)}:${v}`,
      } as any,
      { record: jest.fn(async () => undefined) } as any,
    );

    const [u] = await ds.query(
      `INSERT INTO users (email, full_name, is_active) VALUES ($1, 'NPHIES close-out tester', true) RETURNING id`,
      [`nphies-closeout-user-${suffix}@example.test`],
    );
    USER = u.id;
    const slug = `nphies-closeout-${suffix}`;
    const [t] = await ds.query(
      `INSERT INTO tenants (name, slug, contact_email, approval_status, is_active, created_at)
       VALUES ('NPHIES close-out', $1, $2, 'APPROVED', true, now() at time zone 'utc') RETURNING id`,
      [slug, `${slug}@example.test`],
    );
    tenantA = t.id;
    tenantIds.push(tenantA);
    const [profile] = await ds.query(
      `INSERT INTO nphies_provider_profiles ("tenantId", "branchId", environment, licence_system, licence_value, display_name, branch_enabled)
       VALUES ($1, NULL, 'simulated', 'https://example.invalid/sys', $2, 'Synthetic', true) RETURNING id`,
      [tenantA, `CLOSE-${randomUUID().slice(0, 10)}`],
    );
    const [p] = await ds.query(
      `INSERT INTO nphies_payers (environment, licence_system, licence_value, name_en, kind)
       VALUES ('simulated', 'https://example.invalid/sys', $1, 'Synthetic payer', 'HIC') RETURNING id`,
      [`CLOSE-PAYER-${randomUUID().slice(0, 8)}`],
    );
    payerA = p.id;
    payerIds.push(payerA);
    await ds.query(
      `INSERT INTO nphies_tenant_payers ("tenantId", provider_profile_id, payer_id) VALUES ($1, $2, $3)`,
      [tenantA, profile.id, payerA],
    );
    const [c] = await ds.query(
      `INSERT INTO customers ("tenantId", phone, national_id, national_id_type) VALUES ($1, $2, 'SYNTH-IDENTITY-3000000003', 'NATIONAL_ID') RETURNING id`,
      [tenantA, phone()],
    );
    customerA = c.id;
    customerIds.push(customerA);
  });

  beforeEach(() => gateway.reset());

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

  // ================================================================== 1. parser to ledger
  describe('representative responses through classifier, ledger and parser', () => {
    it('covers every group the owner named (final, partial, missing, unknown)', () => {
      const groups = new Set(ELIGIBILITY_RESPONSE_FIXTURES.map((f) => f.group));
      expect([...groups].sort()).toEqual([
        'final',
        'missing',
        'partial',
        'unknown',
      ]);
      expect(
        new Set(ELIGIBILITY_RESPONSE_FIXTURES.map((f) => f.name)).size,
      ).toBe(ELIGIBILITY_RESPONSE_FIXTURES.length);
    });

    it.each(
      ELIGIBILITY_RESPONSE_FIXTURES.map((f) => [f.group, f.name, f] as const),
    )('[%s] %s', async (_group, _name, fx) => {
      const coverageId = await newCoverage('FX');
      const { check } = await start(`fx-${randomUUID()}`, coverageId);
      const { messageId, body, state } = await deliver(check.id, fx);
      const e = fx.expect;

      // the message
      expect(state).toBe(e.messageState);
      const message = await msgRow(messageId);
      expect(message.state).toBe(e.messageState);
      if (e.messageState === 'OUTCOME_UNKNOWN') {
        // an unreadable answer stays resendable: the bytes are frozen and the state is not DELIVERED
        expect(message.transport_outcome).toBeNull();
        expect(message.response_code).toBeNull();
      }

      // the check
      const done = await eligibility.get(tenantA, check.id);
      expect(done.status).toBe(e.checkStatus);
      expect(done.outcomeCode).toBe(e.outcomeCode);
      expect(done.inforce).toBe(e.inforce);
      expect(done.siteEligibilityCode).toBe(e.siteEligibilityCode);
      expect(done.errorCodes).toEqual(e.errorCodes);
      expect(done.messageState).toBe(e.messageState);
      expect(done.manualVerification).toBeNull();
      const summary = (done.benefitSummary as unknown[] | null) ?? [];
      expect(summary.length).toBe(e.benefitCount);

      // the coverage: only a COMPLETE check with a readable in-force flag moves it; nothing else does
      const [cov] = await ds.query(
        `SELECT status, last_eligibility_check_id FROM insurance_coverages WHERE id = $1`,
        [coverageId],
      );
      expect(cov.status).toBe(e.coverageStatus);
      expect(cov.last_eligibility_check_id).toBe(
        e.coverageLinked ? check.id : null,
      );

      // the ORIGINAL response is preserved exactly, whatever the verdict
      const stored = await ledger.loadResponseBytes(tenantA, messageId);
      expect(stored).not.toBeNull();
      expect(stored!.equals(body)).toBe(true);
      const [ev] = await ds.query(
        `SELECT sha256, byte_length FROM nphies_exchange_evidence WHERE message_id = $1 AND kind = 'RESPONSE'`,
        [messageId],
      );
      expect(ev.sha256).toBe(sha256(body));
      expect(Number(ev.byte_length)).toBe(body.length);

      // no free text of the payer reaches the check
      expect(JSON.stringify(done)).not.toContain(
        'free text that may carry PHI',
      );
    });

    it('keeps queued, partial, unknown-final and message-level unknown apart in what the check shows', async () => {
      const pick = (needle: string) =>
        ELIGIBILITY_RESPONSE_FIXTURES.find((f) => f.name.startsWith(needle))!;
      const cases = {
        queued: pick('queued'),
        partial: pick('partial'),
        unknownFinal: pick('an `outcome` value that is not a FHIR code'),
        messageUnknown: pick(
          'a delivered Bundle with no CoverageEligibilityResponse',
        ),
      };
      const seen: Record<string, string> = {};
      for (const [label, fx] of Object.entries(cases)) {
        const { check } = await start(
          `distinct-${label}-${randomUUID()}`,
          await newCoverage('DS'),
        );
        await deliver(check.id, fx);
        const v = await eligibility.get(tenantA, check.id);
        // all four are OUTCOME_UNKNOWN for staff; the details differ and are all on the view
        expect(v.status).toBe('OUTCOME_UNKNOWN');
        seen[label] = `${v.messageState}/${v.outcomeCode ?? 'null'}`;
      }
      expect(seen).toEqual({
        queued: 'DELIVERED/queued',
        partial: 'DELIVERED/partial',
        unknownFinal: 'DELIVERED/null',
        messageUnknown: 'OUTCOME_UNKNOWN/null',
      });
    });

    it('a non-final answer is stable (no flapping on read), is not polled, and a re-check is a NEW request', async () => {
      const queued = ELIGIBILITY_RESPONSE_FIXTURES.find((f) =>
        f.name.startsWith('queued'),
      )!;
      const coverageId = await newCoverage('RC');
      const { check } = await start(`recheck-1-${randomUUID()}`, coverageId);
      const { messageId } = await deliver(check.id, queued);
      const first = await eligibility.get(tenantA, check.id);
      const second = await eligibility.get(tenantA, check.id);
      expect(second).toEqual(first);
      expect(
        gateway.received.filter((r) => r.messageId === messageId),
      ).toHaveLength(0);

      const again = await start(`recheck-2-${randomUUID()}`, coverageId);
      expect(again.created).toBe(true);
      expect(again.check.id).not.toBe(check.id);
      const m1 = await msgRow(messageId);
      const m2 = await msgRow(await messageIdOf(again.check.id));
      expect(m2.bundle_id).not.toBe(m1.bundle_id);
      expect(m2.message_header_id).not.toBe(m1.message_header_id);
      // the first check and its message are untouched
      expect((await eligibility.get(tenantA, check.id)).outcomeCode).toBe(
        'queued',
      );
    });
  });

  // ================================================================== 2. retry semantics
  describe('retry semantics (initial attempt, retries, stable identity, identical bytes, STALLED)', () => {
    const t0 = new Date('2026-12-01T10:00:00.000Z');
    const at = (seconds: number) => new Date(t0.getTime() + seconds * 1000);
    const timeoutScenario = (key: string) =>
      gateway.setScenario(
        deterministicGuid(tenantA, `eligibility:${key}`),
        'timeout',
      );

    it('1 initial transmission + 3 exact retries = 4 transmissions, one Bundle.id, one MessageHeader.id, identical bytes, then STALLED', async () => {
      const key = `retry-${randomUUID()}`;
      timeoutScenario(key);
      const spy = jest.spyOn(gateway, 'transmit');
      try {
        const { check } = await start(key, await newCoverage('RT'));
        const messageId = await messageIdOf(check.id);
        const before = await msgRow(messageId);
        expect(before.state).toBe('READY');
        expect(before.attempt_count).toBe(0);
        const frozen = await ledger.loadRequestBytes(tenantA, messageId);
        expect(sha256(frozen)).toBe(before.request_sha256);

        const results: Array<{
          state: string;
          next: Date | null;
          attempts: number;
        }> = [];
        let now = t0;
        for (let i = 0; i < 6; i++) {
          const out = await transmit.transmit(tenantA, messageId, now);
          if (out.result === 'SKIPPED') break;
          const row = await msgRow(messageId);
          results.push({
            state: row.state,
            next: row.next_attempt_at,
            attempts: row.attempt_count,
          });
          // the worker mirrors the outcome after every transmit
          await eligibility.applyOutcomeForMessage(tenantA, messageId);
          now = at((i + 1) * 3600);
        }

        // total transmission count: exactly 1 initial + 3 retries
        expect(results.map((r) => r.attempts)).toEqual([1, 2, 3, 4]);
        expect(spy.mock.calls).toHaveLength(4);
        expect(results.map((r) => r.state)).toEqual([
          'OUTCOME_UNKNOWN',
          'OUTCOME_UNKNOWN',
          'OUTCOME_UNKNOWN',
          'STALLED',
        ]);

        // the backoff stored with each unknown outcome: 30 s, 60 s, 120 s; none after the last
        const sentAt = [t0, at(3600), at(7200)];
        [1, 2, 3].forEach((n, i) => {
          expect(results[i].next!.getTime() - sentAt[i].getTime()).toBe(
            resendDelayMs(n, DEFAULT_RESEND_CONFIG),
          );
        });
        expect([30_000, 60_000, 120_000]).toEqual(
          [1, 2, 3].map((n) => resendDelayMs(n, DEFAULT_RESEND_CONFIG)),
        );
        expect(results[3].next).toBeNull();

        // identical bytes: the SHA-256 of every body that reached the gateway is the stored one
        const bodies = spy.mock.calls.map((c) => c[0].body as Buffer);
        expect(new Set(bodies.map(sha256))).toEqual(
          new Set([before.request_sha256]),
        );
        expect(bodies.every((b) => b.equals(frozen))).toBe(true);
        // stable identity: the Bundle.id and the MessageHeader.id inside the bytes are the stored ones, on every send
        for (const b of bodies) {
          const doc = JSON.parse(b.toString('utf8'));
          expect(doc.id).toBe(before.bundle_id);
          expect(doc.entry[0].resource.id).toBe(before.message_header_id);
        }
        expect(new Set(spy.mock.calls.map((c) => c[0].messageId))).toEqual(
          new Set([messageId]),
        );
        const after = await msgRow(messageId);
        expect(after.bundle_id).toBe(before.bundle_id);
        expect(after.message_header_id).toBe(before.message_header_id);
        expect(after.request_sha256).toBe(before.request_sha256);
        expect(
          (await ledger.loadRequestBytes(tenantA, messageId)).equals(frozen),
        ).toBe(true);

        // the state trail: one claim per attempt, one unknown per failed attempt, then STALLED with its reason
        const trail = await ds.query(
          `SELECT from_state, to_state, reason_code FROM nphies_message_events WHERE message_id = $1 ORDER BY event_at, id`,
          [messageId],
        );
        const steps = trail.map(
          (r: any) =>
            `${r.from_state}>${r.to_state}${r.reason_code ? `:${r.reason_code}` : ''}`,
        );
        expect(
          steps.filter((s: string) => s.endsWith('>SENDING')),
        ).toHaveLength(4);
        expect(
          steps.filter(
            (s: string) => s === 'SENDING>OUTCOME_UNKNOWN:NO_RESPONSE',
          ),
        ).toHaveLength(4);
        expect(steps[steps.length - 1]).toBe(
          'OUTCOME_UNKNOWN>STALLED:RESEND_BOUND_EXHAUSTED',
        );

        // final STALLED behaviour: no further transmit, no poll, no status check, the check stays OUTCOME_UNKNOWN
        expect(await transmit.transmit(tenantA, messageId, at(99_999))).toEqual(
          { result: 'SKIPPED', reason: 'NOT_CLAIMABLE' },
        );
        expect(spy.mock.calls).toHaveLength(4);
        const view = await eligibility.get(tenantA, check.id);
        expect(view.status).toBe('OUTCOME_UNKNOWN');
        expect(view.messageState).toBe('STALLED');
        const otherKinds = await ds.query(
          `SELECT DISTINCT event_code FROM nphies_messages WHERE "tenantId" = $1 AND event_code <> 'eligibility-request'`,
          [tenantA],
        );
        expect(otherKinds).toEqual([]);
        // a STALLED message is never swept again
        await maintenance.sweep(at(200_000));
        const jobs = await ds.query(
          `SELECT 1 FROM outbox_jobs WHERE payload->>'messageId' = $1 AND dedupe_key NOT LIKE '%:1'`,
          [messageId],
        );
        expect(jobs).toHaveLength(0);
        // staff can still record a manual verification (T101); it never changes the status
        const noted = await eligibility.recordManualVerification(
          tenantA,
          USER,
          check.id,
          { reference: 'phone call #77' },
        );
        expect(noted.status).toBe('OUTCOME_UNKNOWN');
      } finally {
        spy.mockRestore();
      }
    });

    it('the sweep re-enqueues a message only once its stored backoff has passed, and only once per slot', async () => {
      const key = `sweep-${randomUUID()}`;
      timeoutScenario(key);
      const { check } = await start(key, await newCoverage('SW'));
      const messageId = await messageIdOf(check.id);
      await transmit.transmit(tenantA, messageId, t0);
      const queued = async (n: number) =>
        ds.query(
          `SELECT dedupe_key FROM outbox_jobs WHERE payload->>'messageId' = $1 AND dedupe_key LIKE $2`,
          [messageId, `nphies:tx:${messageId}:${n}%`],
        );

      await maintenance.sweep(at(29));
      expect(await queued(2)).toHaveLength(0);
      await maintenance.sweep(at(31));
      expect(await queued(2)).toHaveLength(1);
      await maintenance.sweep(at(32));
      expect(await queued(2)).toHaveLength(1);
      // the job is addressed to attempt number 2 of the SAME message id
      expect((await queued(2))[0].dedupe_key).toMatch(
        new RegExp(`^nphies:tx:${messageId}:2:s\\d+$`),
      );
    });

    it('max resends 0: one transmission, then STALLED at once (the bound is configuration, not an NPHIES limit)', async () => {
      const key = `noretry-${randomUUID()}`;
      timeoutScenario(key);
      const spy = jest.spyOn(gateway, 'transmit');
      try {
        const { check } = await start(key, await newCoverage('NR'));
        const messageId = await messageIdOf(check.id);
        expect(await transmitNoRetry.transmit(tenantA, messageId, t0)).toEqual({
          result: 'SENT',
          state: 'STALLED',
        });
        expect(spy.mock.calls).toHaveLength(1);
        expect((await msgRow(messageId)).attempt_count).toBe(1);
      } finally {
        spy.mockRestore();
      }
    });

    it('a claim that never recorded a result (a crash) still counts as one of the attempts', async () => {
      const { check } = await start(
        `crash-${randomUUID()}`,
        await newCoverage('CR'),
      );
      const messageId = await messageIdOf(check.id);
      await ledger.claimForSending(tenantA, messageId); // attempt 1 begins, the process dies
      expect((await msgRow(messageId)).attempt_count).toBe(1);
      expect(
        await ledger.recoverStuckSending(new Date(Date.now() + 60_000), at(30)),
      ).toBeGreaterThanOrEqual(1);
      const m = await msgRow(messageId);
      expect(m.state).toBe('OUTCOME_UNKNOWN');
      expect(sha256(await ledger.loadRequestBytes(tenantA, messageId))).toBe(
        m.request_sha256,
      );
      await ledger.claimForSending(tenantA, messageId);
      expect((await msgRow(messageId)).attempt_count).toBe(2);
    });
  });

  // ================================================================== 3. manual verification namespace
  describe('manual-verification note (owner decision 2)', () => {
    const errorFixture = () =>
      ELIGIBILITY_RESPONSE_FIXTURES.find((f) => f.name.startsWith('error:'))!;
    const erroredCheck = async () => {
      const { check } = await start(
        `mv-${randomUUID()}`,
        await newCoverage('MV'),
      );
      await deliver(check.id, errorFixture());
      return check.id;
    };
    const flagsOf = async (id: string) =>
      (
        await ds.query(
          `SELECT flags FROM nphies_eligibility_checks WHERE id = $1`,
          [id],
        )
      )[0].flags;

    it('writes only its own key: every other (system-managed) flag is left byte for byte', async () => {
      const id = await erroredCheck();
      const system = {
        newborn: true,
        transfer: { from: 'SYNTH' },
        list: [1, 2, 3],
        nested: { a: { b: null } },
      };
      await ds.query(
        `UPDATE nphies_eligibility_checks SET flags = $2::jsonb WHERE id = $1`,
        [id, JSON.stringify(system)],
      );
      await eligibility.recordManualVerification(tenantA, USER, id, {
        reference: 'call 2026-12-01 #1',
      });
      const flags = await flagsOf(id);
      const { [MANUAL_VERIFICATION_FLAG]: note, ...rest } = flags;
      expect(rest).toEqual(system);
      expect(Object.keys(note).sort()).toEqual(['at', 'byUserId', 'reference']);
      expect(readManualVerification(flags)).toEqual(note);
    });

    it('a reference that looks like JSON stays a string inside the note and overwrites nothing', async () => {
      const id = await erroredCheck();
      await ds.query(
        `UPDATE nphies_eligibility_checks SET flags = '{"newborn": true}'::jsonb WHERE id = $1`,
        [id],
      );
      const sneaky = '","newborn":false,"x":"';
      await eligibility.recordManualVerification(tenantA, USER, id, {
        reference: sneaky,
      });
      const flags = await flagsOf(id);
      expect(flags.newborn).toBe(true);
      expect(flags.x).toBeUndefined();
      expect(flags[MANUAL_VERIFICATION_FLAG].reference).toBe(sneaky);
    });

    it('refuses a check whose flags are not a JSON object, and changes nothing', async () => {
      const id = await erroredCheck();
      await ds.query(
        `UPDATE nphies_eligibility_checks SET flags = '[1,2]'::jsonb WHERE id = $1`,
        [id],
      );
      expect(
        await reason(
          eligibility.recordManualVerification(tenantA, USER, id, {
            reference: 'x',
          }),
        ),
      ).toBe('NPHIES_ELIGIBILITY_STATE');
      expect(await flagsOf(id)).toEqual([1, 2]);
    });

    it('refuses a reference with a line break or a control character', async () => {
      const id = await erroredCheck();
      for (const bad of ['two\nlines', 'tab\there', 'nul\u0000byte']) {
        expect(
          await reason(
            eligibility.recordManualVerification(tenantA, USER, id, {
              reference: bad,
            }),
          ),
        ).toBe('NPHIES_ELIGIBILITY_INVALID');
      }
      expect(
        (await eligibility.get(tenantA, id)).manualVerification,
      ).toBeNull();
    });

    it('shows only a well-formed note: a malformed value under the key is not a manual verification', async () => {
      const id = await erroredCheck();
      for (const junk of [
        'a string',
        { reference: 'only a reference' },
        {
          byUserId: 'not-a-uuid',
          at: new Date().toISOString(),
          reference: 'r',
        },
        { byUserId: USER, at: 'yesterday', reference: 'r' },
        {
          byUserId: USER,
          at: new Date().toISOString(),
          reference: 'r',
          extra: 1,
        },
        {
          byUserId: USER,
          at: new Date().toISOString(),
          reference: 'x'.repeat(121),
        },
      ]) {
        await ds.query(
          `UPDATE nphies_eligibility_checks SET flags = $2::jsonb WHERE id = $1`,
          [id, JSON.stringify({ [MANUAL_VERIFICATION_FLAG]: junk })],
        );
        expect(
          (await eligibility.get(tenantA, id)).manualVerification,
        ).toBeNull();
      }
      // and recording over junk produces a valid note
      const out = await eligibility.recordManualVerification(
        tenantA,
        USER,
        id,
        { reference: 'clean' },
      );
      expect(out.manualVerification).toMatchObject({
        byUserId: USER,
        reference: 'clean',
      });
    });

    it('is audited each time, a second note keeps the first in the audit trail, and the status never moves', async () => {
      const id = await erroredCheck();
      const before = await eligibility.get(tenantA, id);
      await eligibility.recordManualVerification(tenantA, USER, id, {
        reference: 'first reference',
      });
      const second = await eligibility.recordManualVerification(
        tenantA,
        USER,
        id,
        { reference: 'second reference' },
      );
      expect(second.manualVerification?.reference).toBe('second reference');
      expect({
        s: second.status,
        o: second.outcomeCode,
        i: second.inforce,
        e: second.errorCodes,
      }).toEqual({
        s: before.status,
        o: before.outcomeCode,
        i: before.inforce,
        e: before.errorCodes,
      });
      const rows = await ds.query(
        `SELECT old_values, new_values, "userId" FROM audit_logs
          WHERE "tenantId" = $1 AND action = 'nphies.eligibility.manual_verification' AND entity_id = $2 ORDER BY created_at, id`,
        [tenantA, id],
      );
      expect(rows).toHaveLength(2);
      expect(rows[0].old_values).toBeNull();
      expect(rows[0].new_values.reference).toBe('first reference');
      expect(rows[1].old_values.reference).toBe('first reference');
      expect(rows[1].new_values.reference).toBe('second reference');
      expect(rows.every((r: any) => r.userId === USER)).toBe(true);
    });
  });
});
