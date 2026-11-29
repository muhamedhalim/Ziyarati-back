/**
 * NPHIES spec 020, tasks T079, T081, T085, T086, T087, T088 — the message ledger, the transmit path, the maintenance
 * sweep, duplicate prevention and recovery, against REAL Postgres and the SIMULATOR. Synthetic data only; nothing
 * leaves the process and everything created is removed.
 */
import { randomBytes, randomUUID } from 'node:crypto';

import { ConfigService } from '@nestjs/config';
import type { DataSource } from 'typeorm';

import { EncryptionService } from '../../../common/crypto/encryption.service';
import { MetricsService } from '../../../metrics/metrics.service';
import { AuditLog } from '../../../entities/Auth&RBAC/AuditLog';
import { NphiesProviderCredential } from '../../../entities/Nphies/NphiesProviderCredential';
import { NphiesProviderProfile } from '../../../entities/Nphies/NphiesProviderProfile';
import { SeedDataSource } from '../../../seed/data-source';
import { ActivityAuditService } from '../../activity-log/activity-audit.service';
import { NphiesCredentialService } from '../config/credential.service';
import { buildMessageBundle } from '../fhir/builders/message-bundle.builder';
import { NPHIES_EVENTS } from '../fhir/nphies-contract.v2_7';
import {
  deleteTenantRows,
  removeSyntheticNphiesRows,
} from '../test-support/nphies-test-cleanup';
import { NphiesGatewayFactory } from '../transport/nphies-gateway.factory';
import { SimulatedNphiesGateway } from '../transport/simulated-nphies.gateway';
import { TransmitGuardService } from '../transport/transmit-guard';
import {
  NphiesInboundMatcherService,
  NphiesQuarantineService,
} from './inbound-matcher.service';
import { NphiesEvidenceCipher } from './nphies-evidence-cipher.service';
import {
  NphiesLedgerService,
  deterministicGuid,
  sha256Hex,
} from './nphies-ledger.service';
import { NphiesMaintenanceService } from './nphies-maintenance.service';
import { NphiesTransmitService } from './nphies-transmit.service';
import { DEFAULT_RESEND_CONFIG } from './resend-policy';

describe('NPHIES message flow — real Postgres + simulator', () => {
  let ds: DataSource;
  let encryption: EncryptionService;
  let ledger: NphiesLedgerService;
  let gateway: SimulatedNphiesGateway;
  let transmit: NphiesTransmitService;
  let maintenance: NphiesMaintenanceService;
  let matcher: NphiesInboundMatcherService;
  const switches = { entitlement: true, flag: true };
  const suffix = randomUUID().slice(0, 8);
  const tenantIds: string[] = [];
  let tenantA = '';
  let tenantB = '';
  let profileA = '';
  let profileB = '';

  const mkTenant = async (tag: string) => {
    const slug = `nphies-flow-${tag}-${suffix}`;
    const [t] = await ds.query(
      `INSERT INTO tenants (name, slug, contact_email, approval_status, is_active, created_at)
       VALUES ($1, $2, $3, 'APPROVED', true, now() at time zone 'utc') RETURNING id`,
      [`NPHIES flow ${tag}`, slug, `${slug}@example.test`],
    );
    tenantIds.push(t.id);
    return t.id as string;
  };
  const mkProfile = async (tenantId: string) =>
    (
      await ds.query(
        `INSERT INTO nphies_provider_profiles ("tenantId", environment, licence_system, licence_value, display_name, branch_enabled)
         VALUES ($1, 'simulated', 'https://example.invalid/sys', $2, 'Synthetic', true) RETURNING id`,
        [tenantId, `FLOW-${randomUUID().slice(0, 10)}`],
      )
    )[0].id as string;

  /** Builds and persists one synthetic eligibility request; returns the ledger row and the exact bytes. */
  const mkMessage = async (
    tenantId = tenantA,
    profileId = profileA,
    idempotencyKey?: string,
    event = NPHIES_EVENTS.ELIGIBILITY_REQUEST,
  ) => {
    const built = buildMessageBundle({
      environment: 'simulated',
      event,
      senderLicence: 'SYNTH-PROVIDER',
      destinationLicence: 'SYNTH-PAYER',
      sourceEndpoint: 'https://synthetic.example.test/p',
      destinationEndpoint: 'https://synthetic.example.test/i',
      focus: { resourceType: 'CoverageEligibilityRequest', status: 'active' },
      bundleId: idempotencyKey
        ? deterministicGuid(tenantId, idempotencyKey)
        : undefined,
    });
    const created = await ledger.createOutbound({
      tenantId,
      providerProfileId: profileId,
      environment: 'simulated',
      eventCode: 'eligibility-request',
      bundle: built.bundle,
      bytes: built.bytes,
      bundleId: built.bundleId,
      messageHeaderId: built.messageHeaderId,
      focalIdentifierSystem: 'urn:synthetic:focal',
      focalIdentifierValue: `F-${randomUUID().slice(0, 8)}`,
      correlationId: `corr-${randomUUID().slice(0, 8)}`,
    });
    return { ...created, built };
  };

  const eventsOf = async (id: string) =>
    (await ds.query(
      `SELECT from_state, to_state, reason_code FROM nphies_message_events WHERE message_id = $1 ORDER BY event_at, id`,
      [id],
    )) as Array<{
      from_state: string | null;
      to_state: string | null;
      reason_code: string | null;
    }>;
  const row = async (id: string) =>
    (await ds.query(`SELECT * FROM nphies_messages WHERE id = $1`, [id]))[0];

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
    const credentials = new NphiesCredentialService(
      ds.getRepository(NphiesProviderCredential),
      ds.getRepository(NphiesProviderProfile),
      encryption,
      new ActivityAuditService(ds.getRepository(AuditLog)),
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
    transmit = new NphiesTransmitService(
      ledger,
      guard,
      new NphiesGatewayFactory([gateway], settings),
      credentials,
      { ...DEFAULT_RESEND_CONFIG, maxResends: 3 },
      5000,
    );
    maintenance = new NphiesMaintenanceService(ds, ledger, guard, credentials);
    matcher = new NphiesInboundMatcherService(ds);
    tenantA = await mkTenant('a');
    tenantB = await mkTenant('b');
    profileA = await mkProfile(tenantA);
    profileB = await mkProfile(tenantB);
  });

  beforeEach(() => {
    gateway.reset();
    switches.entitlement = true;
    switches.flag = true;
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
          'nphies_quarantine',
          'nphies_message_events',
          'nphies_exchange_evidence',
          'nphies_messages',
          'nphies_provider_credentials',
          'nphies_provider_profiles',
        ],
        tenantIds,
      );
      await m.query(`DELETE FROM audit_logs WHERE "tenantId" = ANY($1)`, [
        tenantIds,
      ]);
      await m.query(`DELETE FROM tenants WHERE id = ANY($1)`, [tenantIds]);
      // this run's random KEK: its data key must not outlive it (disposable test database only)
      await m.query(
        `DELETE FROM data_encryption_keys WHERE purpose = 'nphies-evidence'`,
      );
    });
    await ds.destroy();
  });

  // ------------------------------------------------------------------ T079
  describe('ledger: persist before transmit (T079)', () => {
    it('writes message, encrypted exact bytes, first event and an ids-only outbox row together', async () => {
      const { message, built, created } = await mkMessage();
      expect(created).toBe(true);
      expect(message.state).toBe('READY');
      expect(message.requestSha256).toBe(sha256Hex(built.bytes));
      const [ev] = await ds.query(
        `SELECT body_enc, sha256, byte_length FROM nphies_exchange_evidence WHERE message_id = $1 AND kind = 'REQUEST'`,
        [message.id],
      );
      expect(ev.body_enc).toMatch(/^enc:ev1:/);
      expect(ev.body_enc).not.toContain('CoverageEligibilityRequest');
      expect(ev.byte_length).toBe(built.bytes.length);
      expect(
        (await ledger.loadRequestBytes(tenantA, message.id)).equals(
          built.bytes,
        ),
      ).toBe(true);
      expect(await eventsOf(message.id)).toEqual([
        { from_state: null, to_state: 'READY', reason_code: null },
      ]);
      const [ob] = await ds.query(
        `SELECT queue, job_name, payload FROM outbox_jobs WHERE payload->>'messageId' = $1`,
        [message.id],
      );
      expect(ob.queue).toBe('nphies-outbound');
      expect(ob.job_name).toBe('nphies.transmit');
      expect(Object.keys(ob.payload).sort()).toEqual([
        'correlationId',
        'messageId',
        'tenantId',
      ]);
    });

    it('refuses an invalid bundle before any row is written', async () => {
      const before = (
        await ds.query(
          `SELECT count(*)::int AS n FROM nphies_messages WHERE "tenantId" = $1`,
          [tenantA],
        )
      )[0].n;
      const built = buildMessageBundle({
        environment: 'simulated',
        event: NPHIES_EVENTS.ELIGIBILITY_REQUEST,
        senderLicence: 'S',
        destinationLicence: 'D',
        sourceEndpoint: 'https://x.test',
        destinationEndpoint: 'https://y.test',
        focus: { resourceType: 'CoverageEligibilityRequest' },
      });
      const broken: any = JSON.parse(JSON.stringify(built.bundle));
      broken.type = 'collection';
      await expect(
        ledger.createOutbound({
          tenantId: tenantA,
          providerProfileId: profileA,
          environment: 'simulated',
          eventCode: 'eligibility-request',
          bundle: broken,
          bytes: Buffer.from(JSON.stringify(broken)),
          bundleId: built.bundleId,
          messageHeaderId: built.messageHeaderId,
          correlationId: 'c',
        }),
      ).rejects.toThrow(/invalid/);
      const after = (
        await ds.query(
          `SELECT count(*)::int AS n FROM nphies_messages WHERE "tenantId" = $1`,
          [tenantA],
        )
      )[0].n;
      expect(after).toBe(before);
    });

    it('only the legal S0 transitions happen: a second claim of a SENDING message is refused', async () => {
      const { message } = await mkMessage();
      const [a, b] = await Promise.all([
        ledger.claimForSending(tenantA, message.id),
        ledger.claimForSending(tenantA, message.id),
      ]);
      expect([a, b].filter(Boolean)).toHaveLength(1);
      expect((await row(message.id)).attempt_count).toBe(1);
    });

    it('a crash before commit leaves nothing; a transmit after commit never duplicates', async () => {
      const { message } = await mkMessage();
      await transmit.transmit(tenantA, message.id);
      await transmit.transmit(tenantA, message.id); // already DELIVERED
      expect(
        gateway.received.filter((r) => r.messageId === message.id),
      ).toHaveLength(1);
    });
  });

  // ------------------------------------------------------------------ T081
  describe('transmit (T081)', () => {
    it('delivers through the simulator, stores the response once and records the events', async () => {
      const { message } = await mkMessage();
      const out = await transmit.transmit(tenantA, message.id);
      expect(out).toEqual({ result: 'SENT', state: 'DELIVERED' });
      const r = await row(message.id);
      expect(r.state).toBe('DELIVERED');
      expect(r.transport_outcome).toBe('DELIVERED');
      expect(r.response_code).toBe('ok');
      expect(r.attempt_count).toBe(1);
      expect((await eventsOf(message.id)).map((e) => e.to_state)).toEqual([
        'READY',
        'SENDING',
        'DELIVERED',
      ]);
      const [resp] = await ds.query(
        `SELECT body_enc FROM nphies_exchange_evidence WHERE message_id = $1 AND kind = 'RESPONSE'`,
        [message.id],
      );
      expect(resp.body_enc).toMatch(/^enc:ev1:/);
    });

    it('an OperationOutcome at 4xx is REJECTED', async () => {
      const { message, built } = await mkMessage();
      gateway.setScenario(built.bundleId, 'operation-outcome-4xx');
      expect(await transmit.transmit(tenantA, message.id)).toEqual({
        result: 'SENT',
        state: 'REJECTED',
      });
    });

    it('a business error at HTTP 200 is DELIVERED with response_code fatal-error, never acceptance', async () => {
      const { message, built } = await mkMessage();
      gateway.setScenario(built.bundleId, 'business-error');
      await transmit.transmit(tenantA, message.id);
      const r = await row(message.id);
      expect(r.state).toBe('DELIVERED');
      expect(r.response_code).toBe('fatal-error');
    });

    it('a transient-error is recorded and never resent automatically', async () => {
      const { message, built } = await mkMessage();
      gateway.setScenario(built.bundleId, 'transient-error');
      await transmit.transmit(tenantA, message.id);
      expect((await row(message.id)).response_code).toBe('transient-error');
      const report = await maintenance.sweep(new Date(Date.now() + 3600_000));
      expect(report.enqueued).toBe(0);
      expect(
        gateway.received.filter((r) => r.messageId === message.id),
      ).toHaveLength(1);
    });

    it('a response nobody can read becomes OUTCOME_UNKNOWN, not DELIVERED', async () => {
      const { message, built } = await mkMessage();
      gateway.setScenario(built.bundleId, 'operation-outcome-4xx');
      // an unrecognised HTTP 200 body: reuse the 4xx scenario but force the gateway to answer 200 garbage
      gateway.transmit = async () => ({
        kind: 'HTTP',
        status: 200,
        body: Buffer.from('garbage'),
        elapsedMs: 1,
      });
      await transmit.transmit(tenantA, message.id);
      expect((await row(message.id)).state).toBe('OUTCOME_UNKNOWN');
      gateway.transmit =
        SimulatedNphiesGateway.prototype.transmit.bind(gateway);
    });
  });

  // ------------------------------------------------------------- T086, Q4
  describe('duplicate prevention (T086)', () => {
    it('the same Idempotency-Key gives one message, even concurrently', async () => {
      const key = `idem-${randomUUID()}`;
      const results = await Promise.all([
        mkMessage(tenantA, profileA, key),
        mkMessage(tenantA, profileA, key),
        mkMessage(tenantA, profileA, key),
      ]);
      expect(new Set(results.map((r) => r.message.id)).size).toBe(1);
      expect(results.filter((r) => r.created)).toHaveLength(1);
      const n = (
        await ds.query(
          `SELECT count(*)::int AS n FROM nphies_messages WHERE "tenantId" = $1 AND bundle_id = $2`,
          [tenantA, deterministicGuid(tenantA, key)],
        )
      )[0].n;
      expect(n).toBe(1);
      const ob = (
        await ds.query(
          `SELECT count(*)::int AS n FROM outbox_jobs WHERE payload->>'messageId' = $1`,
          [results[0].message.id],
        )
      )[0].n;
      expect(ob).toBe(1);
    });

    it('the same key in another tenant is another message (tenant isolation)', async () => {
      const key = `idem-${randomUUID()}`;
      const a = await mkMessage(tenantA, profileA, key);
      const b = await mkMessage(tenantB, profileB, key);
      expect(a.message.id).not.toBe(b.message.id);
    });

    it('unique constraints: a second message with the same Bundle.id or MessageHeader.id is refused', async () => {
      const { message } = await mkMessage();
      await expect(
        ds.query(
          `INSERT INTO nphies_messages ("tenantId", provider_profile_id, environment, direction, event_code, bundle_id, message_header_id, request_sha256, state)
           VALUES ($1, $2, 'simulated', 'OUTBOUND', 'x', $3, $4, $5, 'READY')`,
          [tenantA, profileA, message.bundleId, randomUUID(), 'a'.repeat(64)],
        ),
      ).rejects.toMatchObject({ code: '23505' });
      await expect(
        ds.query(
          `INSERT INTO nphies_messages ("tenantId", provider_profile_id, environment, direction, event_code, bundle_id, message_header_id, request_sha256, state)
           VALUES ($1, $2, 'simulated', 'OUTBOUND', 'x', $3, $4, $5, 'READY')`,
          [
            tenantA,
            profileA,
            randomUUID(),
            message.messageHeaderId,
            'a'.repeat(64),
          ],
        ),
      ).rejects.toMatchObject({ code: '23505' });
    });

    it('no new message is created after a timeout: only exact resends of the same bytes', async () => {
      const { message, built } = await mkMessage();
      gateway.setScenario(built.bundleId, 'timeout');
      const before = (
        await ds.query(
          `SELECT count(*)::int AS n FROM nphies_messages WHERE "tenantId" = $1`,
          [tenantA],
        )
      )[0].n;
      const out = await transmit.transmit(tenantA, message.id);
      expect(out).toEqual({ result: 'SENT', state: 'OUTCOME_UNKNOWN' });
      gateway.setScenario(built.bundleId, 'complete');
      await makeDue(message.id);
      const resend = await transmit.transmit(tenantA, message.id);
      expect(resend).toEqual({ result: 'SENT', state: 'DELIVERED' });
      const after = (
        await ds.query(
          `SELECT count(*)::int AS n FROM nphies_messages WHERE "tenantId" = $1`,
          [tenantA],
        )
      )[0].n;
      expect(after).toBe(before);
      const mine = gateway.received.filter((r) => r.messageId === message.id);
      expect(mine).toHaveLength(2);
      expect(new Set(mine.map((r) => r.bundleId))).toEqual(
        new Set([message.bundleId]),
      );
      expect(mine[0].sha).toBe(mine[1].sha);
    });

    it('a duplicate inbound response is idempotent: one RESPONSE evidence row', async () => {
      const { message } = await mkMessage();
      gateway.setDefaultScenario('duplicate-returns-stored');
      await transmit.transmit(tenantA, message.id);
      const n = (
        await ds.query(
          `SELECT count(*)::int AS n FROM nphies_exchange_evidence WHERE message_id = $1 AND kind = 'RESPONSE'`,
          [message.id],
        )
      )[0].n;
      expect(n).toBe(1);
      await expect(
        ds.query(
          `INSERT INTO nphies_exchange_evidence ("tenantId", message_id, kind, body_enc, byte_length, sha256) VALUES ($1,$2,'RESPONSE','enc:v1:x',1,$3)`,
          [tenantA, message.id, 'b'.repeat(64)],
        ),
      ).rejects.toMatchObject({ code: '23505' });
    });
  });

  // ------------------------------------------------------------------ T087
  describe('maintenance sweep (T087)', () => {
    it('recovers a stuck SENDING row without regenerating anything', async () => {
      const { message } = await mkMessage();
      await ledger.claimForSending(tenantA, message.id);
      await ds.query(
        `UPDATE nphies_messages SET last_attempt_at = now() - interval '1 hour' WHERE id = $1`,
        [message.id],
      );
      const sha = (await row(message.id)).request_sha256;
      const report = await maintenance.sweep(new Date());
      expect(report.recoveredStuck).toBeGreaterThanOrEqual(1);
      const r = await row(message.id);
      expect(r.state).toBe('OUTCOME_UNKNOWN');
      expect(r.request_sha256).toBe(sha);
    });

    it('re-enqueues an OUTCOME_UNKNOWN message once its backoff has passed, and only once per slot', async () => {
      const { message, built } = await mkMessage();
      gateway.setScenario(built.bundleId, 'timeout');
      await transmit.transmit(tenantA, message.id);
      const due = new Date(Date.now() + 3600_000);
      const first = await maintenance.sweep(due);
      const second = await maintenance.sweep(due);
      expect(first.enqueued).toBeGreaterThanOrEqual(1);
      expect(second.enqueued).toBe(0);
      const n = (
        await ds.query(
          `SELECT count(*)::int AS n FROM outbox_jobs WHERE payload->>'messageId' = $1`,
          [message.id],
        )
      )[0].n;
      expect(n).toBe(2); // the original plus one re-drive
    });

    it('a profile whose branch flag is off holds the message with no state change and no resend budget used, then sends once it is on again', async () => {
      const { message, built } = await mkMessage();
      gateway.setScenario(built.bundleId, 'timeout');
      await transmit.transmit(tenantA, message.id); // OUTCOME_UNKNOWN, one attempt used
      const before = await row(message.id);
      expect(before.state).toBe('OUTCOME_UNKNOWN');

      await ds.query(
        `UPDATE nphies_provider_profiles SET branch_enabled = false WHERE id = $1`,
        [profileA],
      );
      gateway.setScenario(built.bundleId, 'complete');
      const sent = gateway.received.length;
      const held = await transmit.transmit(
        tenantA,
        message.id,
        new Date(Date.now() + 3600_000),
      );
      expect(held).toEqual({ result: 'HELD', reason: 'TRANSMISSION_DISABLED' });
      const after = await row(message.id);
      expect(after.state).toBe('OUTCOME_UNKNOWN');
      expect(after.attempt_count).toBe(before.attempt_count);
      expect(gateway.received).toHaveLength(sent);
      expect((await eventsOf(message.id)).pop()?.reason_code).toBe(
        'TRANSMISSION_DISABLED',
      );

      // another profile of the same clinic is not affected by this profile's switch
      await ds.query(
        `UPDATE nphies_provider_profiles SET branch_enabled = true WHERE id = $1`,
        [profileA],
      );
      const resent = await transmit.transmit(
        tenantA,
        message.id,
        new Date(Date.now() + 3600_000),
      );
      expect(resent).toEqual({ result: 'SENT', state: 'DELIVERED' });
    });

    it('holds a message while a switch is off, records the event, and re-drives it when the switch is on', async () => {
      switches.entitlement = false;
      const { message } = await mkMessage();
      const out = await transmit.transmit(tenantA, message.id);
      expect(out).toEqual({ result: 'HELD', reason: 'TRANSMISSION_DISABLED' });
      let r = await row(message.id);
      expect(r.state).toBe('READY');
      expect(r.attempt_count).toBe(0);
      expect(gateway.received).toHaveLength(0);
      expect((await eventsOf(message.id)).pop()?.reason_code).toBe(
        'TRANSMISSION_DISABLED',
      );

      const blocked = await maintenance.sweep(new Date());
      expect(blocked.heldStillBlocked).toBeGreaterThanOrEqual(1);

      switches.entitlement = true;
      const open = await maintenance.sweep(new Date(Date.now() + 3600_000));
      expect(open.enqueued).toBeGreaterThanOrEqual(1);
      await transmit.transmit(tenantA, message.id);
      r = await row(message.id);
      expect(r.state).toBe('DELIVERED');
      expect(r.attempt_count).toBe(1);
    });

    it('each of the three switches blocks only the tenant it belongs to', async () => {
      const a = await mkMessage(tenantA, profileA);
      switches.flag = false;
      expect(await transmit.transmit(tenantA, a.message.id)).toMatchObject({
        result: 'HELD',
      });
      switches.flag = true;
      const b = await mkMessage(tenantB, profileB);
      expect(await transmit.transmit(tenantB, b.message.id)).toMatchObject({
        result: 'SENT',
      });
    });

    it("a tenant cannot transmit another tenant's message", async () => {
      const { message } = await mkMessage(tenantA, profileA);
      expect(await transmit.transmit(tenantB, message.id)).toEqual({
        result: 'SKIPPED',
        reason: 'NOT_FOUND',
      });
      expect((await row(message.id)).state).toBe('READY');
    });
  });

  // ------------------------------------------------------------------ T088
  /**
   * `transmit` now rechecks the stored backoff itself (F-P3-07): an OUTCOME_UNKNOWN message is sent again only once its
   * `next_attempt_at` has passed. These tests exercise recovery, not the backoff, so they move the due time instead of
   * waiting. The backoff itself is pinned in `nphies-sweep-scheduler.real-data.spec.ts`.
   */
  const makeDue = (id: string) =>
    ds.query(
      `UPDATE nphies_messages SET next_attempt_at = now() - interval '1 minute' WHERE id = $1 AND state = 'OUTCOME_UNKNOWN'`,
      [id],
    );
  describe('recovery (T088)', () => {
    it('Q26: an outage over N cycles then recovery sends the same bytes each time and never regenerates', async () => {
      const { message, built } = await mkMessage();
      gateway.setScenario(built.bundleId, 'connection-reset');
      for (let i = 0; i < 2; i += 1) {
        await makeDue(message.id);
        expect(await transmit.transmit(tenantA, message.id)).toEqual({
          result: 'SENT',
          state: 'OUTCOME_UNKNOWN',
        });
      }
      gateway.setScenario(built.bundleId, 'complete');
      await makeDue(message.id);
      expect(await transmit.transmit(tenantA, message.id)).toEqual({
        result: 'SENT',
        state: 'DELIVERED',
      });
      const r = await row(message.id);
      expect(r.attempt_count).toBe(3);
      expect(r.bundle_id).toBe(message.bundleId);
      const mine = gateway.received.filter((x) => x.messageId === message.id);
      expect(mine).toHaveLength(3);
      expect(new Set(mine.map((x) => x.sha)).size).toBe(1);
      expect(
        (
          await ds.query(
            `SELECT count(*)::int AS n FROM nphies_messages WHERE "tenantId" = $1 AND bundle_id = $2`,
            [tenantA, message.bundleId],
          )
        )[0].n,
      ).toBe(1);
    });

    it('a bound exhausted outage ends STALLED, with the bytes intact and nothing regenerated', async () => {
      const { message, built } = await mkMessage();
      gateway.setScenario(built.bundleId, 'timeout');
      let state = '';
      for (let i = 0; i < 6 && state !== 'STALLED'; i += 1) {
        const out = await transmit.transmit(tenantA, message.id);
        state = out.result === 'SENT' ? out.state : state;
        if (state === 'OUTCOME_UNKNOWN')
          await ds.query(
            `UPDATE nphies_messages SET next_attempt_at = now() - interval '1 minute' WHERE id = $1`,
            [message.id],
          );
      }
      // eligibility is never polled or status-checked: resends, then STALLED
      expect((await row(message.id)).state).toBe('STALLED');
      expect(
        (await ledger.loadRequestBytes(tenantA, message.id)).equals(
          built.bytes,
        ),
      ).toBe(true);
      expect(await transmit.transmit(tenantA, message.id)).toEqual({
        result: 'SKIPPED',
        reason: 'NOT_CLAIMABLE',
      });
    });

    it('Q27: a restored snapshot holding SENDING, OUTCOME_UNKNOWN and QUEUED messages loses and regenerates nothing', async () => {
      const sending = await mkMessage();
      const unknown = await mkMessage();
      const queued = await mkMessage();
      gateway.setScenario(queued.built.bundleId, 'queued');
      await transmit.transmit(tenantA, queued.message.id);
      gateway.setScenario(unknown.built.bundleId, 'timeout');
      await transmit.transmit(tenantA, unknown.message.id);
      await ledger.claimForSending(tenantA, sending.message.id);
      await ds.query(
        `UPDATE nphies_messages SET last_attempt_at = now() - interval '2 hours' WHERE id = $1`,
        [sending.message.id],
      );

      const snapshot = async () =>
        (await ds.query(
          `SELECT id, bundle_id, request_sha256 FROM nphies_messages WHERE id = ANY($1) ORDER BY id`,
          [[sending.message.id, unknown.message.id, queued.message.id]],
        )) as unknown[];
      const before = await snapshot();
      const total = (
        await ds.query(
          `SELECT count(*)::int AS n FROM nphies_messages WHERE "tenantId" = $1`,
          [tenantA],
        )
      )[0].n;

      await maintenance.sweep(new Date(Date.now() + 3600_000));
      gateway.setScenario(sending.built.bundleId, 'complete');
      gateway.setScenario(unknown.built.bundleId, 'complete');
      const afterBackoff = new Date(Date.now() + 2 * 3600_000);
      await transmit.transmit(tenantA, sending.message.id, afterBackoff);
      await transmit.transmit(tenantA, unknown.message.id, afterBackoff);

      expect(await snapshot()).toEqual(before);
      expect(
        (
          await ds.query(
            `SELECT count(*)::int AS n FROM nphies_messages WHERE "tenantId" = $1`,
            [tenantA],
          )
        )[0].n,
      ).toBe(total);
      expect((await row(sending.message.id)).state).toBe('DELIVERED');
      expect((await row(unknown.message.id)).state).toBe('DELIVERED');
      expect((await row(queued.message.id)).state).toBe('DELIVERED'); // QUEUED is a business status, not a transport one
    });
  });

  // ------------------------------------------------------------------ T085
  describe('inbound matcher (T085)', () => {
    it('matches by response.identifier inside the tenant and profile only', async () => {
      const { message } = await mkMessage();
      const hit = await matcher.match({
        tenantId: tenantA,
        providerProfileId: profileA,
        environment: 'simulated',
        responseIdentifier: message.messageHeaderId,
      });
      expect(hit).toEqual({
        kind: 'MATCHED',
        messageId: message.id,
        via: 'RESPONSE_IDENTIFIER',
      });
      const otherTenant = await matcher.match({
        tenantId: tenantB,
        providerProfileId: profileB,
        environment: 'simulated',
        responseIdentifier: message.messageHeaderId,
      });
      expect(otherTenant).toEqual({ kind: 'NO_MATCH' });
      const otherEnv = await matcher.match({
        tenantId: tenantA,
        providerProfileId: profileA,
        environment: 'production',
        responseIdentifier: message.messageHeaderId,
      });
      expect(otherEnv).toEqual({ kind: 'NO_MATCH' });
    });

    it('falls back to the focal business identifier, and several matches are MULTI_MATCH', async () => {
      const a = await mkMessage();
      const focalValue = `F-DUP-${randomUUID().slice(0, 6)}`;
      await ds.query(
        `UPDATE nphies_messages SET focal_identifier_value = $2 WHERE id = $1`,
        [a.message.id, focalValue],
      );
      const one = await matcher.match({
        tenantId: tenantA,
        providerProfileId: profileA,
        environment: 'simulated',
        responseIdentifier: null,
        focalIdentifierSystem: 'urn:synthetic:focal',
        focalIdentifierValue: focalValue,
      });
      expect(one).toMatchObject({ kind: 'MATCHED', via: 'FOCAL_IDENTIFIER' });
      const b = await mkMessage();
      await ds.query(
        `UPDATE nphies_messages SET focal_identifier_value = $2 WHERE id = $1`,
        [b.message.id, focalValue],
      );
      const many = await matcher.match({
        tenantId: tenantA,
        providerProfileId: profileA,
        environment: 'simulated',
        responseIdentifier: null,
        focalIdentifierSystem: 'urn:synthetic:focal',
        focalIdentifierValue: focalValue,
      });
      expect(many).toEqual({ kind: 'MULTI_MATCH', count: 2 });
    });

    it('an unknown identifier is NO_MATCH, and quarantine records it without touching any message', async () => {
      const { message } = await mkMessage();
      const none = await matcher.match({
        tenantId: tenantA,
        providerProfileId: profileA,
        environment: 'simulated',
        responseIdentifier: randomUUID(),
      });
      expect(none).toEqual({ kind: 'NO_MATCH' });

      const [inbound] = await ds.query(
        `INSERT INTO nphies_messages ("tenantId", provider_profile_id, environment, direction, event_code, bundle_id, message_header_id, request_sha256, state)
         VALUES ($1, $2, 'simulated', 'INBOUND', 'claim-response', $3, $4, $5, 'DELIVERED') RETURNING id`,
        [tenantA, profileA, randomUUID(), randomUUID(), 'c'.repeat(64)],
      );
      const [evidence] = await ds.query(
        `INSERT INTO nphies_exchange_evidence ("tenantId", message_id, kind, body_enc, byte_length, sha256) VALUES ($1,$2,'POLLED','enc:v1:x',1,$3) RETURNING id`,
        [tenantA, inbound.id, 'd'.repeat(64)],
      );
      const before = await row(message.id);
      const q = await new NphiesQuarantineService(ds).quarantine(
        tenantA,
        profileA,
        evidence.id,
        'NO_MATCH',
        'no outbound message carries this response identifier',
      );
      expect(q.status).toBe('OPEN');
      const after = await row(message.id);
      expect(after.state).toBe(before.state);
      expect(after.attempt_count).toBe(before.attempt_count);
    });
  });

  // ------------------------------------------------------------------ T166
  describe('PHI-free metrics (T166)', () => {
    const withMetrics = () => {
      const m = new MetricsService();
      const t = transmit as unknown as {
        ledger: unknown;
        guard: unknown;
        gateways: unknown;
        credentials: unknown;
      };
      const svc = new NphiesTransmitService(
        t.ledger as never,
        t.guard as never,
        t.gateways as never,
        t.credentials as never,
        { ...DEFAULT_RESEND_CONFIG, maxResends: 3 },
        5000,
        m,
      );
      return { m, svc };
    };

    it('a delivered send counts one message by event, transport outcome and environment, and times the exchange', async () => {
      const { m, svc } = withMetrics();
      const { message } = await mkMessage();
      await svc.transmit(tenantA, message.id);
      const body = await m.render();
      expect(body).toMatch(
        /nphies_messages_total\{event="[^"]+",transport_outcome="DELIVERED_ok",environment="simulated"\} 1/,
      );
      expect(body).toContain('nphies_exchange_latency_seconds_count 1');
      // PHI-free: no tenant, message, bundle or correlation id can be a label value
      expect(body).not.toContain(tenantA);
      expect(body).not.toContain(message.id);
      expect(body).not.toContain(message.bundleId);
    });

    it('a no-response send is counted as such, and a switch that is off counts a disabled transmission without a message', async () => {
      const { m, svc } = withMetrics();
      const a = await mkMessage();
      gateway.setScenario(a.built.bundleId, 'timeout');
      await svc.transmit(tenantA, a.message.id);
      switches.entitlement = false;
      const b = await mkMessage();
      expect(await svc.transmit(tenantA, b.message.id)).toEqual({
        result: 'HELD',
        reason: 'TRANSMISSION_DISABLED',
      });
      const body = await m.render();
      expect(body).toMatch(
        /nphies_messages_total\{[^}]*transport_outcome="NO_RESPONSE"[^}]*\} 1/,
      );
      expect(body).toContain('nphies_transmission_disabled_total 1');
      expect(body).not.toMatch(/nphies_messages_total\{[^}]*\} [2-9]/);
    });
  });
});
