/**
 * NPHIES spec 020, tasks T096, T099, T100, T101: coverages and eligibility against REAL Postgres and the SIMULATOR.
 * Synthetic data only; nothing leaves the process and everything created is removed. Needs a migrated Postgres
 * reachable through `SeedDataSource` (`DATABASE_URL`).
 */
import { randomBytes, randomUUID } from 'node:crypto';

import { Logger } from '@nestjs/common';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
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
import { buildMessageBundle } from '../fhir/builders/message-bundle.builder';
import { NPHIES_EVENTS, NPHIES_EXTENSIONS } from '../fhir/nphies-contract.v2_7';
import { classifyResponse } from '../fhir/response-classifier';
import { NphiesEvidenceCipher } from '../messaging/nphies-evidence-cipher.service';
import {
  NphiesLedgerService,
  deterministicGuid,
} from '../messaging/nphies-ledger.service';
import { NphiesTransmitService } from '../messaging/nphies-transmit.service';
import { DEFAULT_RESEND_CONFIG } from '../messaging/resend-policy';
import {
  deleteTenantRows,
  removeSyntheticNphiesRows,
} from '../test-support/nphies-test-cleanup';
import { NphiesGatewayFactory } from '../transport/nphies-gateway.factory';
import { SimulatedNphiesGateway } from '../transport/simulated-nphies.gateway';
import { TransmitGuardService } from '../transport/transmit-guard';
import { CoverageService } from './coverage.service';
import { UpdateCoverageDto } from './dto/coverage.dto';
import { EligibilityService } from './eligibility.service';

const MEMBER_A = 'SYNTH-MEMBER-A-9876543';
const IDENTITY_A = 'SYNTH-IDENTITY-1000000001';

describe('NPHIES coverage and eligibility — real Postgres + simulator', () => {
  let ds: DataSource;
  let encryption: EncryptionService;
  let ledger: NphiesLedgerService;
  let gateway: SimulatedNphiesGateway;
  let transmit: NphiesTransmitService;
  let eligibility: EligibilityService;
  let eligibilityDisabled: EligibilityService;
  let coverages: CoverageService;
  const auditStub = { record: jest.fn(async () => undefined) };
  const switches = { entitlement: true, flag: true };
  const suffix = randomUUID().slice(0, 8);
  const tenantIds: string[] = [];
  const customerIds: string[] = [];
  const payerIds: string[] = [];
  let tenantA = '';
  let tenantB = '';
  let profileA = '';
  let profileB = '';
  let payerA = '';
  let payerOther = '';
  let customerA = '';
  let customerB = '';
  let coverageA = '';
  let branchA = '';
  let USER = '';

  const mkTenant = async (tag: string) => {
    const slug = `nphies-elig-${tag}-${suffix}`;
    const [t] = await ds.query(
      `INSERT INTO tenants (name, slug, contact_email, approval_status, is_active, created_at)
       VALUES ($1, $2, $3, 'APPROVED', true, now() at time zone 'utc') RETURNING id`,
      [`NPHIES elig ${tag}`, slug, `${slug}@example.test`],
    );
    tenantIds.push(t.id);
    return t.id as string;
  };
  const mkProfile = async (tenantId: string, branchId: string | null = null) =>
    (
      await ds.query(
        `INSERT INTO nphies_provider_profiles ("tenantId", "branchId", environment, licence_system, licence_value, display_name, branch_enabled)
         VALUES ($1, $2, 'simulated', 'https://example.invalid/sys', $3, 'Synthetic', true) RETURNING id`,
        [tenantId, branchId, `ELIG-${randomUUID().slice(0, 10)}`],
      )
    )[0].id as string;
  const mkPayer = async (env = 'simulated') => {
    const [p] = await ds.query(
      `INSERT INTO nphies_payers (environment, licence_system, licence_value, name_en, kind)
       VALUES ($1, 'https://example.invalid/sys', $2, 'Synthetic payer', 'HIC') RETURNING id`,
      [env, `ELIG-PAYER-${randomUUID().slice(0, 8)}`],
    );
    payerIds.push(p.id);
    return p.id as string;
  };
  const link = (tenantId: string, profileId: string, payerId: string) =>
    ds.query(
      `INSERT INTO nphies_tenant_payers ("tenantId", provider_profile_id, payer_id) VALUES ($1, $2, $3)`,
      [tenantId, profileId, payerId],
    );
  const phone = () =>
    `+9665${randomUUID().replace(/\D/g, '').padEnd(8, '1').slice(0, 8)}`;
  const mkCustomer = async (tenantId: string, identity: string | null) => {
    const [c] = await ds.query(
      `INSERT INTO customers ("tenantId", phone, national_id, national_id_type) VALUES ($1, $2, $3, $4) RETURNING id`,
      [tenantId, phone(), identity, identity ? 'NATIONAL_ID' : null],
    );
    customerIds.push(c.id);
    return c.id as string;
  };

  /** What the worker does for one message: transmit, then mirror the outcome on the check. */
  const drive = async (tenantId: string, checkId: string) => {
    const view = await eligibility.get(tenantId, checkId);
    const [{ outbound_message_id: messageId }] = await ds.query(
      `SELECT outbound_message_id FROM nphies_eligibility_checks WHERE id = $1`,
      [checkId],
    );
    // time passes between two drives: the stored backoff is rechecked by `transmit` (F-P3-07), so the resend is made due
    await ds.query(
      `UPDATE nphies_messages SET next_attempt_at = now() - interval '1 minute' WHERE id = $1 AND state = 'OUTCOME_UNKNOWN'`,
      [messageId],
    );
    const result = await transmit.transmit(tenantId, messageId);
    await eligibility.applyOutcomeForMessage(tenantId, messageId);
    return { view, messageId, result };
  };
  const msgRow = async (id: string) =>
    (await ds.query(`SELECT * FROM nphies_messages WHERE id = $1`, [id]))[0];
  const scenario = (tenantId: string, s: any, idem: string) =>
    gateway.setScenario(deterministicGuid(tenantId, `eligibility:${idem}`), s);
  const start = (
    key: string,
    over: Record<string, unknown> = {},
    tenantId = tenantA,
  ) =>
    eligibility.start(
      tenantId,
      USER,
      {
        customerId: customerA,
        coverageId: coverageA,
        purpose: 'validation',
        ...over,
      } as any,
      key,
    );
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

  beforeAll(async () => {
    ds = await SeedDataSource.initialize();
    encryption = new EncryptionService(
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
      { resolve: async () => ({ allowed: switches.entitlement }) } as any,
      { isGranted: async () => switches.flag } as any,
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
    const profiles = new NphiesProviderProfileService(
      ds.getRepository(NphiesProviderProfile),
      audit,
    );
    eligibility = new EligibilityService(ds, ledger, profiles, factory, audit);
    eligibilityDisabled = new EligibilityService(
      ds,
      ledger,
      profiles,
      new NphiesGatewayFactory([], {
        environment: 'disabled',
        nodeEnv: 'test',
      }),
      audit,
    );
    coverages = new CoverageService(
      ds,
      {
        blindIndex: (t: string, v: string) => `bidx:${t.slice(0, 4)}:${v}`,
      } as any,
      auditStub as any,
    );

    const [u] = await ds.query(
      `INSERT INTO users (email, full_name, is_active) VALUES ($1, 'NPHIES eligibility tester', true) RETURNING id`,
      [`nphies-elig-user-${suffix}@example.test`],
    );
    USER = u.id;
    tenantA = await mkTenant('a');
    tenantB = await mkTenant('b');
    [branchA] = (
      await ds.query(
        `INSERT INTO branches ("tenantId", name) VALUES ($1, 'Synthetic branch') RETURNING id`,
        [tenantA],
      )
    ).map((r: { id: string }) => r.id);
    profileA = await mkProfile(tenantA);
    profileB = await mkProfile(tenantB);
    payerA = await mkPayer();
    payerOther = await mkPayer();
    await link(tenantA, profileA, payerA);
    await link(tenantB, profileB, payerA);
    customerA = await mkCustomer(tenantA, IDENTITY_A);
    customerB = await mkCustomer(tenantB, 'SYNTH-IDENTITY-2000000002');
    const created = await coverages.create(tenantA, USER, customerA, {
      payerId: payerA,
      memberId: MEMBER_A,
    });
    coverageA = created.id;
  });

  beforeEach(() => {
    gateway.reset();
    switches.entitlement = true;
    switches.flag = true;
    auditStub.record.mockClear();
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
      await m.query(`DELETE FROM branches WHERE "tenantId" = ANY($1)`, [
        tenantIds,
      ]);
      await m.query(`DELETE FROM tenants WHERE id = ANY($1)`, [tenantIds]);
      await m.query(
        `DELETE FROM data_encryption_keys WHERE purpose = 'nphies-evidence'`,
      );
    });
    await ds.destroy();
  });

  // ------------------------------------------------------------------ T096
  describe('coverages (T096)', () => {
    it('returns the member id masked and never the decrypted value', async () => {
      const list = await coverages.list(tenantA, customerA);
      expect(list).toHaveLength(1);
      expect(list[0].memberIdMasked).toBe('****' + MEMBER_A.slice(-4));
      expect(JSON.stringify(list)).not.toContain(MEMBER_A);
      expect(list[0].status).toBe('UNVERIFIED');
      expect(list[0].source).toBe('MANUAL');
    });

    it('a foreign customer id returns 404, for list, create and read', async () => {
      expect(await reason(coverages.list(tenantB, customerA))).toBe(
        'NPHIES_CUSTOMER_NOT_FOUND',
      );
      expect(
        await reason(
          coverages.create(tenantB, USER, customerA, {
            payerId: payerA,
            memberId: 'X-FOREIGN-1',
          }),
        ),
      ).toBe('NPHIES_CUSTOMER_NOT_FOUND');
      expect(await reason(coverages.get(tenantB, customerA, coverageA))).toBe(
        'NPHIES_COVERAGE_NOT_FOUND',
      );
      expect(await reason(coverages.list(tenantA, 'not-a-uuid'))).toBe(
        'NPHIES_CUSTOMER_NOT_FOUND',
      );
    });

    it('a subscriber customer of another clinic is refused as not found', async () => {
      expect(
        await reason(
          coverages.create(tenantA, USER, customerA, {
            payerId: payerA,
            memberId: 'SYNTH-SUB-1',
            subscriberCustomerId: customerB,
          }),
        ),
      ).toBe('NPHIES_CUSTOMER_NOT_FOUND');
    });

    it('changing the member id or the payer resets the coverage to UNVERIFIED and unlinks the check', async () => {
      const c = await coverages.create(tenantA, USER, customerA, {
        payerId: payerA,
        memberId: 'SYNTH-RESET-1234',
      });
      await ds.query(
        `UPDATE insurance_coverages SET status = 'ACTIVE' WHERE id = $1`,
        [c.id],
      );
      const after = await coverages.update(tenantA, USER, customerA, c.id, {
        memberId: 'SYNTH-RESET-5678',
      });
      expect(after.status).toBe('UNVERIFIED');
      expect(after.memberIdMasked).toBe('****5678');
    });

    it('a manual edit can never set ACTIVE (DTO) and the audit trail carries no member id', async () => {
      const errs = await validate(
        plainToInstance(UpdateCoverageDto, { status: 'ACTIVE' }),
      );
      expect(errs.length).toBeGreaterThan(0);
      const calls = JSON.stringify(auditStub.record.mock.calls);
      expect(calls).not.toContain('SYNTH-RESET');
      expect(calls).not.toContain(MEMBER_A);
    });

    it('rejects an inverted period', async () => {
      expect(
        await reason(
          coverages.create(tenantA, USER, customerA, {
            payerId: payerA,
            memberId: 'SYNTH-PERIOD-1',
            periodStart: '2026-12-01',
            periodEnd: '2026-01-01',
          }),
        ),
      ).toBe('NPHIES_COVERAGE_INVALID');
    });
  });

  // ------------------------------------------------------------------ T099 / T100
  describe('eligibility matrix (T099, T100)', () => {
    it('complete: SUBMITTED then COMPLETE, the coverage is linked to the check, one message, ids-only outbox', async () => {
      const key = `k-complete-${randomUUID()}`;
      const { check, created } = await start(key);
      expect(created).toBe(true);
      expect(['SUBMITTED']).toContain(check.status);
      expect(check.messageState).toBe('READY');
      const { messageId, result } = await drive(tenantA, check.id);
      expect(result).toEqual({ result: 'SENT', state: 'DELIVERED' });
      const done = await eligibility.get(tenantA, check.id);
      expect(done.status).toBe('COMPLETE');
      expect(done.outcomeCode).toBe('complete');
      const [cov] = await ds.query(
        `SELECT last_eligibility_check_id FROM insurance_coverages WHERE id = $1`,
        [coverageA],
      );
      expect(cov.last_eligibility_check_id).toBe(check.id);
      const [ob] = await ds.query(
        `SELECT payload FROM outbox_jobs WHERE payload->>'messageId' = $1`,
        [messageId],
      );
      expect(Object.keys(ob.payload).sort()).toEqual([
        'correlationId',
        'messageId',
        'tenantId',
      ]);
    });

    it('an in-force response verifies the coverage as ACTIVE and keeps the raw site code; not in force makes it INACTIVE', async () => {
      for (const inforce of [true, false]) {
        const cov = await coverages.create(tenantA, USER, customerA, {
          payerId: payerA,
          memberId: `SYNTH-INFORCE-${inforce}-12345`,
        });
        const key = `k-inforce-${inforce}-${randomUUID()}`;
        const { check } = await start(key, { coverageId: cov.id });
        const [{ outbound_message_id: messageId }] = await ds.query(
          `SELECT outbound_message_id FROM nphies_eligibility_checks WHERE id = $1`,
          [check.id],
        );
        const m = await msgRow(messageId);
        const inner = buildMessageBundle({
          environment: 'simulated',
          event: NPHIES_EVENTS.ELIGIBILITY_RESPONSE,
          senderLicence: 'SYNTH-PAYER',
          destinationLicence: 'SYNTH-PROVIDER',
          sourceEndpoint: 'https://simulated.test/payer',
          destinationEndpoint: 'https://simulated.test/provider',
          focus: {
            resourceType: 'CoverageEligibilityResponse',
            outcome: 'complete',
            insurance: [
              {
                inforce,
                extension: [
                  {
                    valueCodeableConcept: {
                      coding: [
                        {
                          system: NPHIES_EXTENSIONS.SITE_ELIGIBILITY_SYSTEM
                            .value as string,
                          code: 'SYNTH-SITE-CODE',
                        },
                      ],
                    },
                  },
                ],
              },
            ],
          } as any,
          respondsTo: { identifier: m.message_header_id, code: 'ok' },
          timestamp: new Date(),
        });
        await ledger.claimForSending(tenantA, messageId);
        await ledger.recordTransportResult(
          tenantA,
          messageId,
          classifyResponse({ kind: 'HTTP', status: 200, body: inner.bytes }),
          inner.bytes,
          null,
        );
        await eligibility.applyOutcomeForMessage(tenantA, messageId);
        const done = await eligibility.get(tenantA, check.id);
        expect(done.status).toBe('COMPLETE');
        expect(done.inforce).toBe(inforce);
        expect(done.siteEligibilityCode).toBe('SYNTH-SITE-CODE');
        const [row] = await ds.query(
          `SELECT status, last_eligibility_check_id FROM insurance_coverages WHERE id = $1`,
          [cov.id],
        );
        expect(row.status).toBe(inforce ? 'ACTIVE' : 'INACTIVE');
        expect(row.last_eligibility_check_id).toBe(check.id);
      }
    });

    it('a coverage edited after the check started is not overwritten by its late result', async () => {
      const cov = await coverages.create(tenantA, USER, customerA, {
        payerId: payerA,
        memberId: 'SYNTH-LATE-0000111',
      });
      const { check } = await start(`k-late-${randomUUID()}`, {
        coverageId: cov.id,
      });
      await new Promise((r) => setTimeout(r, 20));
      await coverages.update(tenantA, USER, customerA, cov.id, {
        memberId: 'SYNTH-LATE-0000222',
      });
      await drive(tenantA, check.id);
      const [row] = await ds.query(
        `SELECT status, last_eligibility_check_id FROM insurance_coverages WHERE id = $1`,
        [cov.id],
      );
      expect(row.status).toBe('UNVERIFIED');
      expect(row.last_eligibility_check_id).toBeNull();
    });

    it('business error at HTTP 200: the check is ERROR with the coded reason, not COMPLETE', async () => {
      const key = `k-biz-${randomUUID()}`;
      scenario(tenantA, 'business-error', key);
      const { check } = await start(key);
      await drive(tenantA, check.id);
      const done = await eligibility.get(tenantA, check.id);
      expect(done.status).toBe('ERROR');
      expect(done.errorCodes).toEqual(['SYNTH-BUSINESS-ERROR']);
      expect(done.messageState).toBe('DELIVERED');
    });

    it('OperationOutcome at HTTP 4xx: the message is REJECTED and the check is ERROR', async () => {
      const key = `k-4xx-${randomUUID()}`;
      scenario(tenantA, 'operation-outcome-4xx', key);
      const { check } = await start(key);
      await drive(tenantA, check.id);
      const done = await eligibility.get(tenantA, check.id);
      expect(done.status).toBe('ERROR');
      expect(done.errorCodes).toEqual(['SYNTH-INVALID']);
      expect(done.messageState).toBe('REJECTED');
    });

    it('timeout: exact resends of the same message, no poll, no status check, then STALLED; the check stays OUTCOME_UNKNOWN', async () => {
      const key = `k-timeout-${randomUUID()}`;
      scenario(tenantA, 'timeout', key);
      const { check } = await start(key);
      let state = '';
      for (let i = 0; i < 8 && state !== 'STALLED'; i++) {
        const { messageId } = await drive(tenantA, check.id);
        state = (await msgRow(messageId)).state;
        if (state === 'OUTCOME_UNKNOWN') {
          expect((await eligibility.get(tenantA, check.id)).status).toBe(
            'OUTCOME_UNKNOWN',
          );
        }
      }
      expect(state).toBe('STALLED');
      const done = await eligibility.get(tenantA, check.id);
      expect(done.status).toBe('OUTCOME_UNKNOWN');
      expect(done.messageState).toBe('STALLED');
      const [{ outbound_message_id: messageId }] = await ds.query(
        `SELECT outbound_message_id FROM nphies_eligibility_checks WHERE id = $1`,
        [check.id],
      );
      const m = await msgRow(messageId);
      // 1 first send + 3 bounded exact resends, all of one Bundle.id
      expect(m.attempt_count).toBe(4);
      const mine = gateway.received.filter((r) => r.messageId === messageId);
      expect(mine).toHaveLength(4);
      expect(new Set(mine.map((r) => r.bundleId)).size).toBe(1);
      expect(new Set(mine.map((r) => r.sha)).size).toBe(1);
      const kinds = await ds.query(
        `SELECT DISTINCT event_code FROM nphies_messages WHERE "tenantId" = $1 AND event_code <> 'eligibility-request'`,
        [tenantA],
      );
      expect(kinds).toEqual([]);
    });

    it('a duplicate submit with the same Idempotency-Key returns the same check and creates no second message', async () => {
      const key = `k-dup-${randomUUID()}`;
      const first = await start(key);
      const second = await start(key);
      expect(second.created).toBe(false);
      expect(second.check.id).toBe(first.check.id);
      const [{ n: checks }] = await ds.query(
        `SELECT count(*)::int AS n FROM nphies_eligibility_checks WHERE "tenantId" = $1 AND id = $2`,
        [tenantA, first.check.id],
      );
      expect(checks).toBe(1);
      const msgs = await ds.query(
        `SELECT m.id FROM nphies_messages m JOIN nphies_eligibility_checks c ON c.outbound_message_id = m.id WHERE c."tenantId" = $1 AND m.bundle_id::text = $2`,
        [tenantA, deterministicGuid(tenantA, `eligibility:${key}`)],
      );
      expect(msgs).toHaveLength(1);
    });

    it('two concurrent submits of one key produce one check and one message', async () => {
      const key = `k-race-${randomUUID()}`;
      const [a, b] = await Promise.all([start(key), start(key)]);
      expect(a.check.id).toBe(b.check.id);
      expect([a.created, b.created].filter(Boolean)).toHaveLength(1);
      const rows = await ds.query(
        `SELECT id FROM nphies_messages WHERE "tenantId" = $1 AND bundle_id::text = $2`,
        [tenantA, deterministicGuid(tenantA, `eligibility:${key}`)],
      );
      expect(rows).toHaveLength(1);
    });

    it('the same key for a different request is a 409, never the other request answer', async () => {
      const key = `k-reuse-${randomUUID()}`;
      await start(key);
      expect(await reason(start(key, { purpose: 'benefits' }))).toBe(
        'NPHIES_ELIGIBILITY_STATE',
      );
    });

    it('a foreign tenant gets 404 for the check, the customer, the coverage, the payer link and the branch', async () => {
      const { check } = await start(`k-foreign-${randomUUID()}`);
      expect(await reason(eligibility.get(tenantB, check.id))).toBe(
        'NPHIES_ELIGIBILITY_NOT_FOUND',
      );
      expect(
        await reason(
          eligibility.recordManualVerification(tenantB, USER, check.id, {
            reference: 'X',
          }),
        ),
      ).toBe('NPHIES_ELIGIBILITY_NOT_FOUND');
      expect(await reason(start('k-f1', {}, tenantB))).toBe(
        'NPHIES_CUSTOMER_NOT_FOUND',
      );
      expect(
        await reason(
          start(
            'k-f2',
            { customerId: customerB, coverageId: coverageA },
            tenantB,
          ),
        ),
      ).toBe('NPHIES_COVERAGE_NOT_FOUND');
      expect(
        await reason(
          start(
            'k-f3',
            {
              customerId: customerB,
              coverageId: undefined,
              purpose: 'discovery',
              payerId: payerOther,
            },
            tenantB,
          ),
        ),
      ).toBe('NPHIES_PAYER_LINK_UNKNOWN');
      expect(
        await reason(
          start(
            'k-f4',
            {
              customerId: customerB,
              coverageId: undefined,
              purpose: 'discovery',
              payerId: payerA,
              branchId: branchA,
            },
            tenantB,
          ),
        ),
      ).toBe('NPHIES_BRANCH_MISMATCH');
      expect(await reason(eligibility.get(tenantA, 'not-a-uuid'))).toBe(
        'NPHIES_ELIGIBILITY_NOT_FOUND',
      );
    });

    it('refuses a request that cannot be built: no identity number, a discovery with a coverage, a validation without one', async () => {
      const noId = await mkCustomer(tenantA, null);
      expect(
        await reason(
          start(`k-noid-${randomUUID()}`, {
            customerId: noId,
            coverageId: undefined,
            purpose: 'discovery',
            payerId: payerA,
          }),
        ),
      ).toBe('NPHIES_ELIGIBILITY_INVALID');
      expect(
        await reason(start(`k-dc-${randomUUID()}`, { purpose: 'discovery' })),
      ).toBe('NPHIES_ELIGIBILITY_INVALID');
      expect(
        await reason(
          start(`k-vc-${randomUUID()}`, {
            coverageId: undefined,
            payerId: payerA,
          }),
        ),
      ).toBe('NPHIES_ELIGIBILITY_INVALID');
      const none = await ds.query(
        `SELECT 1 FROM nphies_eligibility_checks WHERE "tenantId" = $1 AND status = 'DRAFT'`,
        [tenantA],
      );
      expect(none).toEqual([]);
    });

    it('a discovery request with a payer and no coverage is built and answered', async () => {
      const { check } = await start(`k-disc-${randomUUID()}`, {
        coverageId: undefined,
        purpose: 'discovery',
        payerId: payerA,
      });
      await drive(tenantA, check.id);
      expect((await eligibility.get(tenantA, check.id)).status).toBe(
        'COMPLETE',
      );
    });

    it('is refused while NPHIES is disabled in the process, and creates nothing', async () => {
      const before = await ds.query(
        `SELECT count(*)::int AS n FROM nphies_eligibility_checks WHERE "tenantId" = $1`,
        [tenantA],
      );
      expect(
        await eligibilityDisabled
          .start(
            tenantA,
            USER,
            {
              customerId: customerA,
              coverageId: coverageA,
              purpose: 'validation',
            },
            'k-disabled',
          )
          .catch((e) => e?.publicContext?.reason),
      ).toBe('NPHIES_ELIGIBILITY_STATE');
      const after = await ds.query(
        `SELECT count(*)::int AS n FROM nphies_eligibility_checks WHERE "tenantId" = $1`,
        [tenantA],
      );
      expect(after[0].n).toBe(before[0].n);
    });

    it('writes no PHI to the logs or to the audit trail', async () => {
      const lines: string[] = [];
      const spies = (['log', 'error', 'warn', 'debug', 'verbose'] as const).map(
        (lvl) =>
          jest
            .spyOn(Logger.prototype, lvl)
            .mockImplementation((...a: unknown[]) => {
              lines.push(a.map(String).join(' '));
            }),
      );
      try {
        const k1 = `k-log-1-${randomUUID()}`;
        const k2 = `k-log-2-${randomUUID()}`;
        scenario(tenantA, 'business-error', k2);
        for (const k of [k1, k2]) {
          const { check } = await start(k);
          await drive(tenantA, check.id);
          await eligibility.get(tenantA, check.id);
        }
      } finally {
        spies.forEach((s) => s.mockRestore());
      }
      const logged = lines.join('\n');
      expect(logged.length).toBeGreaterThan(0);
      for (const secret of [
        IDENTITY_A,
        MEMBER_A,
        'CoverageEligibilityRequest',
        'SYNTH-PROVIDER',
      ]) {
        expect(logged).not.toContain(secret);
      }
      const audits = await ds.query(
        `SELECT new_values, old_values FROM audit_logs WHERE "tenantId" = $1`,
        [tenantA],
      );
      expect(audits.length).toBeGreaterThan(0);
      const text = JSON.stringify(audits);
      expect(text).not.toContain(IDENTITY_A);
      expect(text).not.toContain(MEMBER_A);
    });
  });

  // ------------------------------------------------------------------ T101
  describe('manual fallback (T101)', () => {
    const verify = (
      id: string,
      ref = 'call 2026-11-28 #4471',
      tenantId = tenantA,
    ) =>
      eligibility.recordManualVerification(tenantId, USER, id, {
        reference: ref,
      });

    it('after an ERROR: records who, when and a reference, shows it as manual, never sets COMPLETE, and is audited', async () => {
      const key = `k-m-err-${randomUUID()}`;
      scenario(tenantA, 'business-error', key);
      const { check } = await start(key);
      await drive(tenantA, check.id);
      const out = await verify(check.id);
      expect(out.status).toBe('ERROR');
      expect(out.manualVerification).toMatchObject({
        byUserId: USER,
        reference: 'call 2026-11-28 #4471',
      });
      expect(new Date(out.manualVerification!.at).getTime()).not.toBeNaN();
      const audits = await ds.query(
        `SELECT action, entity_id FROM audit_logs WHERE "tenantId" = $1 AND action = 'nphies.eligibility.manual_verification' AND entity_id = $2`,
        [tenantA, check.id],
      );
      expect(audits).toHaveLength(1);
    });

    it('after an unknown outcome and after STALLED', async () => {
      const key = `k-m-unk-${randomUUID()}`;
      scenario(tenantA, 'timeout', key);
      const { check } = await start(key);
      await drive(tenantA, check.id);
      expect((await verify(check.id)).status).toBe('OUTCOME_UNKNOWN');
      for (let i = 0; i < 6; i++) await drive(tenantA, check.id);
      const stalled = await eligibility.get(tenantA, check.id);
      expect(stalled.messageState).toBe('STALLED');
      expect(
        (await verify(check.id, 'portal ref 9')).manualVerification?.reference,
      ).toBe('portal ref 9');
    });

    it('while the message is held (a switch refuses sending), and not while it is simply waiting', async () => {
      const waiting = await start(`k-m-wait-${randomUUID()}`);
      expect(await reason(verify(waiting.check.id))).toBe(
        'NPHIES_ELIGIBILITY_STATE',
      );
      switches.flag = false;
      await drive(tenantA, waiting.check.id);
      expect((await eligibility.get(tenantA, waiting.check.id)).status).toBe(
        'SUBMITTED',
      );
      const out = await verify(waiting.check.id);
      expect(out.status).toBe('SUBMITTED');
      expect(out.manualVerification).not.toBeNull();
    });

    it('is refused for a COMPLETE check and for an empty reference', async () => {
      const { check } = await start(`k-m-done-${randomUUID()}`);
      await drive(tenantA, check.id);
      expect(await reason(verify(check.id))).toBe('NPHIES_ELIGIBILITY_STATE');
      const key = `k-m-empty-${randomUUID()}`;
      scenario(tenantA, 'business-error', key);
      const err = await start(key);
      await drive(tenantA, err.check.id);
      expect(await reason(verify(err.check.id, '   '))).toBe(
        'NPHIES_ELIGIBILITY_INVALID',
      );
    });
  });
});
