/**
 * NPHIES spec 020 Phase 7 — the operational read paths, against REAL Postgres (T166, T167, T168, T173, T174).
 *
 * One seeded world proves the SQL of the open-count gauges, the certificate scan, the quarantine list and resolve, and the
 * support diagnostics DTO, and that the DTO and the quarantine list leak none of the seeded synthetic PHI, key material or
 * summary text. Needs a migrated Postgres through `SeedDataSource` (`DATABASE_URL`); everything is synthetic and removed
 * in `afterAll`.
 */
import { randomUUID } from 'node:crypto';
import 'reflect-metadata';
import type { DataSource } from 'typeorm';

import { PRIVATE_CACHE_KEY } from '../../common/http/private-cache.decorator';
import { SeedDataSource } from '../../seed/data-source';
import { SupportNphiesService } from '../platform-support/support-nphies.service';
import { NphiesCertificateExpiryService } from './config/cert-expiry.service';
import { NphiesEvidenceController } from './messaging/evidence.controller';
import { NphiesQuarantineService } from './messaging/inbound-matcher.service';
import { NphiesMaintenanceService } from './messaging/nphies-maintenance.service';
import { NphiesQuarantineController } from './messaging/quarantine.controller';
import {
  deleteTenantRows,
  removeSyntheticNphiesRows,
} from './test-support/nphies-test-cleanup';

const LIC = 'https://example.invalid/synthetic-licence-system';
const SHA = 'a'.repeat(64);
// Seeded synthetic values that must NEVER appear in any support or quarantine response.
const SEEDED = {
  nationalId: '1000000019',
  memberId: 'MEMBER-SEEDED-7788',
  patientName: 'Synthetic Patient Zed',
  diagnosis: 'Z99.9-SEEDED',
  serviceCode: 'SBS-SEEDED-1234',
  keyMaterial: 'enc:v1:SEEDED-PRIVATE-KEY-MATERIAL',
  chain: 'enc:v1:SEEDED-CHAIN-MATERIAL',
  summary: 'SEEDED_SUMMARY_TEXT_WITH_PHI',
  amount: '98765.43',
};

describe('NPHIES operational read paths — real Postgres (Phase 7)', () => {
  let ds: DataSource;
  const suffix = randomUUID().slice(0, 8);
  const tenantIds: string[] = [];
  const payerIds: string[] = [];
  let tenantA = '';
  let tenantB = '';
  let profileA = '';
  let profileB = '';
  let credentialA = '';
  let quarantineA = '';
  let quarantineB = '';
  let unknownMessage = '';
  const user = randomUUID();

  const mkTenant = async (tag: string) => {
    const [t] = await ds.query(
      `INSERT INTO tenants (name, slug, contact_email, approval_status, is_active, created_at)
       VALUES ($1, $2, $3, 'APPROVED', true, now() at time zone 'utc') RETURNING id`,
      [
        `Ops ${tag}`,
        `ops-${tag}-${suffix}`,
        `ops-${tag}-${suffix}@example.test`,
      ],
    );
    tenantIds.push(t.id);
    return t.id as string;
  };
  const mkProfile = async (tenant: string, env: string, prod = false) => {
    const [p] = await ds.query(
      `INSERT INTO nphies_provider_profiles ("tenantId", environment, licence_system, licence_value, display_name, branch_enabled, production_enabled)
       VALUES ($1, $2, $3, $4, 'Synthetic clinic', true, $5) RETURNING id`,
      [tenant, env, LIC, `OPS-${randomUUID().slice(0, 8)}`, prod],
    );
    return p.id as string;
  };
  const mkMessage = async (
    tenant: string,
    profile: string,
    state: string,
    direction = 'OUTBOUND',
    event = 'eligibility-request',
  ) => {
    const [m] = await ds.query(
      `INSERT INTO nphies_messages ("tenantId", provider_profile_id, environment, direction, event_code, bundle_id, message_header_id, request_sha256, state, attempt_count, correlation_id)
       VALUES ($1, $2, 'simulated', $3, $4, $5, $6, $7, $8, 2, $9) RETURNING id`,
      [
        tenant,
        profile,
        direction,
        event,
        randomUUID(),
        randomUUID(),
        SHA,
        state,
        `corr-${randomUUID().slice(0, 6)}`,
      ],
    );
    return m.id as string;
  };
  const mkEvidence = async (
    tenant: string,
    message: string,
    kind: string,
    body = 'enc:v1:x',
  ) => {
    const [e] = await ds.query(
      `INSERT INTO nphies_exchange_evidence ("tenantId", message_id, kind, body_enc, byte_length, sha256)
       VALUES ($1, $2, $3, $4, 10, $5) RETURNING id`,
      [tenant, message, kind, body, SHA],
    );
    return e.id as string;
  };

  beforeAll(async () => {
    ds = SeedDataSource.isInitialized
      ? SeedDataSource
      : await SeedDataSource.initialize();
    tenantA = await mkTenant('a');
    tenantB = await mkTenant('b');
    profileA = await mkProfile(tenantA, 'production', true);
    profileB = await mkProfile(tenantB, 'simulated');

    const [c] = await ds.query(
      `INSERT INTO nphies_provider_credentials ("tenantId", provider_profile_id, environment, state, private_key_enc, certificate_chain_enc,
                                                subject, fingerprint_sha256, not_before, not_after)
       VALUES ($1, $2, 'production', 'ACTIVE', $3, $4, 'CN=SEEDED-SUBJECT', $5, now() - interval '300 days', now() + interval '3 days 1 hour')
       RETURNING id`,
      [
        tenantA,
        profileA,
        SEEDED.keyMaterial,
        SEEDED.chain,
        'ab12cd34ef56' + '0'.repeat(52),
      ],
    );
    credentialA = c.id;

    unknownMessage = await mkMessage(tenantA, profileA, 'OUTCOME_UNKNOWN');
    await mkMessage(tenantA, profileA, 'STALLED', 'OUTBOUND', 'claim-request');
    await mkMessage(
      tenantA,
      profileA,
      'DELIVERED',
      'OUTBOUND',
      'claim-request',
    );
    await mkMessage(tenantB, profileB, 'OUTCOME_UNKNOWN');
    await ds.query(
      `INSERT INTO nphies_message_events ("tenantId", message_id, from_state, to_state, reason_code, actor)
       VALUES ($1, $2, 'SENDING', 'OUTCOME_UNKNOWN', 'NO_RESPONSE', 'system')`,
      [tenantA, unknownMessage],
    );
    await ds.query(
      `INSERT INTO nphies_poll_runs ("tenantId", provider_profile_id, trigger_kind, result, messages_received)
       VALUES ($1, $2, 'MANUAL', 'OK', 2)`,
      [tenantA, profileA],
    );

    const inboundA = await mkMessage(
      tenantA,
      profileA,
      'DELIVERED',
      'INBOUND',
      'claim-response',
    );
    const evA = await mkEvidence(
      tenantA,
      inboundA,
      'POLLED',
      `enc:v1:${SEEDED.patientName}`,
    );
    const inboundB = await mkMessage(
      tenantB,
      profileB,
      'DELIVERED',
      'INBOUND',
      'claim-response',
    );
    const evB = await mkEvidence(tenantB, inboundB, 'POLLED');
    const q = new NphiesQuarantineService(ds);
    quarantineA = (
      await q.quarantine(tenantA, profileA, evA, 'NO_MATCH', SEEDED.summary)
    ).id;
    quarantineB = (
      await q.quarantine(tenantB, profileB, evB, 'MULTI_MATCH', null)
    ).id;

    const [payer] = await ds.query(
      `INSERT INTO nphies_payers (environment, licence_system, licence_value, name_en, kind)
       VALUES ('simulated', $1, $2, 'Synthetic payer', 'HIC') RETURNING id`,
      [LIC, `OPS-PAYER-${suffix}`],
    );
    payerIds.push(payer.id);
    await ds.query(
      `INSERT INTO nphies_payment_reconciliations ("tenantId", provider_profile_id, payer_id, inbound_message_id, environment,
          payment_amount, currency, status, mismatch_checks)
       VALUES ($1, $2, $3, $4, 'simulated', $5, 'SAR', 'MISMATCH', '[{"check":"CURRENCY"},{"check":"ALLOCATION_TOTAL"}]'::jsonb)`,
      [tenantA, profileA, payer.id, inboundA, SEEDED.amount],
    );
  });

  afterAll(async () => {
    await removeSyntheticNphiesRows(ds, async (m) => {
      await deleteTenantRows(
        m,
        [
          'nphies_payment_reconciliations',
          'nphies_quarantine',
          'nphies_message_events',
          'nphies_poll_runs',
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
      await m.query(`DELETE FROM nphies_payers WHERE id = ANY($1)`, [payerIds]);
      await m.query(`DELETE FROM tenants WHERE id = ANY($1)`, [tenantIds]);
    });
    await ds.destroy();
  });

  describe('open-work gauges (T166)', () => {
    it('counts OUTCOME_UNKNOWN, STALLED, open quarantine and the failed mismatch checks, across tenants', async () => {
      const svc = new NphiesMaintenanceService(
        ds,
        {} as never,
        {} as never,
        {} as never,
      );
      const c = await svc.openCounts();
      // other suites' rows may coexist on a shared scratch DB, so assert the seeded contribution as a lower bound
      expect(c.outcomeUnknown).toBeGreaterThanOrEqual(2);
      expect(c.stalled).toBeGreaterThanOrEqual(1);
      expect(c.quarantine).toBeGreaterThanOrEqual(2);
      expect(c.mismatchByCheck.CURRENCY).toBeGreaterThanOrEqual(1);
      expect(c.mismatchByCheck.ALLOCATION_TOTAL).toBeGreaterThanOrEqual(1);
      // the result carries counts and closed check names only
      expect(Object.keys(c).sort()).toEqual([
        'mismatchByCheck',
        'outcomeUnknown',
        'quarantine',
        'stalled',
      ]);
    });
  });

  describe('certificate scan against the real schema (T167)', () => {
    it('finds the ACTIVE credential, reports its days and SEV2, and never touches key columns', async () => {
      const svc = new NphiesCertificateExpiryService(ds, {
        get: () => undefined,
      } as never);
      const r = await svc.scan(new Date());
      const mine = r.alerts.find((a) => a.credentialId === credentialA);
      expect(mine).toMatchObject({ severity: 'SEV2', daysToExpiry: 3 });
      expect(r.minDaysToExpiry).not.toBeNull();
      expect(JSON.stringify(r)).not.toContain('SEEDED');
    });

    it('an expired ACTIVE credential on an enabled production profile is SEV1', async () => {
      await ds.query(
        `UPDATE nphies_provider_credentials SET not_after = now() - interval '2 days' WHERE id = $1`,
        [credentialA],
      );
      const svc = new NphiesCertificateExpiryService(ds, {
        get: () => undefined,
      } as never);
      const r = await svc.scan(new Date());
      expect(
        r.alerts.find((a) => a.credentialId === credentialA)?.severity,
      ).toBe('SEV1');
      await ds.query(
        `UPDATE nphies_provider_credentials SET not_after = now() + interval '3 days 1 hour' WHERE id = $1`,
        [credentialA],
      );
    });
  });

  describe('quarantine list and resolve (T173)', () => {
    const quarantine = new NphiesQuarantineService(ds as never);
    const audit = { record: jest.fn(async () => undefined) };
    const ctx = (tenant: string) => ({ requireTenantId: () => tenant });
    const controller = (tenant: string) =>
      new NphiesQuarantineController(
        quarantine,
        audit as never,
        ctx(tenant) as never,
      );

    beforeAll(() => {
      (quarantine as unknown as { dataSource: DataSource }).dataSource = ds;
    });

    it("lists only this clinic's open items with reason, age and the coded summary, and never a payload or evidence id", async () => {
      const list = await controller(tenantA).list({});
      expect(list.map((x) => x.id)).toEqual([quarantineA]);
      expect(Object.keys(list[0]).sort()).toEqual([
        'ageSeconds',
        'createdAt',
        'id',
        'providerProfileId',
        'reason',
        'resolvedAt',
        'sanitizedSummary',
        'status',
      ]);
      expect(JSON.stringify(list)).not.toMatch(
        /inbound_evidence|inboundEvidence|body_enc|SEEDED-PHI/,
      );
      expect(list[0].reason).toBe('NO_MATCH');
      expect(list[0].ageSeconds).toBeGreaterThanOrEqual(0);
    });

    it("another clinic's item is a 404 and nothing changes; the controller never audits a failed resolve", async () => {
      audit.record.mockClear();
      await expect(
        controller(tenantB).resolve(quarantineA, { resolution: 'RESOLVED' }, {
          id: user,
        } as never),
      ).rejects.toMatchObject({
        publicContext: { reason: 'NPHIES_QUARANTINE_NOT_FOUND' },
      });
      const [row] = await ds.query(
        `SELECT status FROM nphies_quarantine WHERE id = $1`,
        [quarantineA],
      );
      expect(row.status).toBe('OPEN');
      expect(audit.record).not.toHaveBeenCalled();
    });

    it('resolves one item, audits it with ids only, applies no message, and a second resolve is a 409', async () => {
      const before = await ds.query(
        `SELECT id, state, attempt_count FROM nphies_messages WHERE "tenantId" = $1 ORDER BY id`,
        [tenantA],
      );
      const view = await controller(tenantA).resolve(
        quarantineA,
        { resolution: 'RESOLVED' },
        { id: user } as never,
      );
      expect(view).toMatchObject({ id: quarantineA, status: 'RESOLVED' });
      expect(audit.record).toHaveBeenCalledWith(
        expect.objectContaining({
          tenantId: tenantA,
          action: 'nphies.quarantine.resolve',
          entityId: quarantineA,
          actorUserId: user,
          after: { resolution: 'RESOLVED', reason: 'NO_MATCH' },
        }),
      );
      expect(JSON.stringify(audit.record.mock.calls)).not.toContain(
        SEEDED.summary,
      );
      const [row] = await ds.query(
        `SELECT status, resolved_by_user_id FROM nphies_quarantine WHERE id = $1`,
        [quarantineA],
      );
      expect(row.status).toBe('RESOLVED');
      const after = await ds.query(
        `SELECT id, state, attempt_count FROM nphies_messages WHERE "tenantId" = $1 ORDER BY id`,
        [tenantA],
      );
      expect(after).toEqual(before); // resolving applies nothing
      await expect(
        controller(tenantA).resolve(quarantineA, { resolution: 'DISCARDED' }, {
          id: user,
        } as never),
      ).rejects.toMatchObject({
        publicContext: { reason: 'NPHIES_QUARANTINE_STATE' },
      });
      // clinic B's item is untouched
      const [b] = await ds.query(
        `SELECT status FROM nphies_quarantine WHERE id = $1`,
        [quarantineB],
      );
      expect(b.status).toBe('OPEN');
    });
  });

  describe('support diagnostics DTO (T174, R-21)', () => {
    const svc = () =>
      new SupportNphiesService(
        ds,
        { resolve: async (id: string) => ({ id }) } as never,
        { resolve: async () => ({ allowed: true }) } as never,
        { isGranted: async () => true } as never,
      );

    beforeAll(async () => {
      // a second OPEN item for clinic A: the resolve test above closed the first, and this block must not depend on order
      const [src] = await ds.query(
        `SELECT inbound_evidence_id, provider_profile_id FROM nphies_quarantine WHERE id = $1`,
        [quarantineA],
      );
      await ds.query(
        `INSERT INTO nphies_quarantine ("tenantId", provider_profile_id, inbound_evidence_id, reason, sanitized_summary)
         VALUES ($1, $2, $3, 'UNKNOWN_REFERENCE', $4)`,
        [
          tenantA,
          src.provider_profile_id,
          src.inbound_evidence_id,
          SEEDED.summary,
        ],
      );
    });

    it('locks the R-21 allow-list: every key at every level is named (a new field fails this test)', async () => {
      const r = await svc().diagnostics(tenantA);
      expect(Object.keys(r).sort()).toEqual([
        'ledgerCounts',
        'openMessages',
        'pollRuns',
        'profiles',
        'quarantine',
        'tenantId',
      ]);
      expect(Object.keys(r.profiles[0]).sort()).toEqual([
        'branchId',
        'credential',
        'environment',
        'id',
        'licencePresent',
        'switches',
      ]);
      expect(Object.keys(r.profiles[0].switches).sort()).toEqual([
        'branchEnabled',
        'entitlementOn',
        'productionEnabled',
      ]);
      expect(Object.keys(r.profiles[0].credential!).sort()).toEqual([
        'daysToExpiry',
        'fingerprintPrefix',
        'notAfter',
        'state',
      ]);
      expect(Object.keys(r.ledgerCounts[0]).sort()).toEqual([
        'count',
        'eventCode',
        'state',
      ]);
      expect(Object.keys(r.openMessages[0]).sort()).toEqual([
        'attemptCount',
        'correlationId',
        'createdAt',
        'eventCode',
        'lastReasonCode',
        'messageId',
        'state',
        'updatedAt',
      ]);
      expect(Object.keys(r.pollRuns[0]).sort()).toEqual([
        'messagesReceived',
        'result',
        'startedAt',
        'trigger',
      ]);
      expect(Object.keys(r.quarantine[0]).sort()).toEqual([
        'ageSeconds',
        'id',
        'reason',
      ]);
    });

    it('reports the operational facts of the seeded clinic', async () => {
      const r = await svc().diagnostics(tenantA);
      expect(r.profiles).toHaveLength(1);
      expect(r.profiles[0]).toMatchObject({
        environment: 'production',
        licencePresent: true,
        switches: {
          entitlementOn: true,
          branchEnabled: true,
          productionEnabled: true,
        },
        credential: {
          state: 'ACTIVE',
          fingerprintPrefix: 'ab12cd34ef56',
          daysToExpiry: 3,
        },
      });
      expect(r.openMessages.map((m) => m.state).sort()).toEqual([
        'OUTCOME_UNKNOWN',
        'STALLED',
      ]);
      expect(
        r.openMessages.find((m) => m.state === 'OUTCOME_UNKNOWN'),
      ).toMatchObject({ lastReasonCode: 'NO_RESPONSE', attemptCount: 2 });
      expect(
        r.ledgerCounts.find(
          (l) => l.state === 'DELIVERED' && l.eventCode === 'claim-request',
        )?.count,
      ).toBe(1);
      expect(r.pollRuns[0]).toMatchObject({
        trigger: 'MANUAL',
        result: 'OK',
        messagesReceived: 2,
      });
    });

    it('is tenant scoped: clinic B sees none of clinic A', async () => {
      const r = await svc().diagnostics(tenantB);
      expect(r.profiles.map((p) => p.id)).toEqual([profileB]);
      expect(r.openMessages).toHaveLength(1);
      expect(JSON.stringify(r)).not.toContain(profileA);
    });

    it('leaks none of the seeded name, national id, member id, diagnosis, service code, amount, key, chain, subject or summary text', async () => {
      const text = JSON.stringify(await svc().diagnostics(tenantA));
      for (const v of Object.values(SEEDED)) expect(text).not.toContain(v);
      expect(text).not.toContain('CN=SEEDED-SUBJECT');
      expect(text).not.toMatch(/private_key|certificate_chain|body_enc/i);
    });
  });

  describe('evidence read (T168)', () => {
    const build = (tenant: string, present = true) => {
      const ledger = {
        get: jest.fn(async () => (present ? { id: unknownMessage } : null)),
        loadRequestBytes: jest.fn(async () =>
          Buffer.from('{"resourceType":"Bundle","synthetic":true}'),
        ),
        loadResponseBytes: jest.fn(async () => null),
      };
      const audit = { record: jest.fn(async () => undefined) };
      const c = new NphiesEvidenceController(
        ledger as never,
        audit as never,
        { requireTenantId: () => tenant } as never,
      );
      return { c, ledger, audit };
    };

    it('returns the stored text and writes one audit event with ids and a flag, never the content', async () => {
      const { c, audit } = build(tenantA);
      const out = await c.read(unknownMessage, { id: user } as never);
      expect(out).toEqual({
        messageId: unknownMessage,
        request: '{"resourceType":"Bundle","synthetic":true}',
        response: null,
      });
      expect(audit.record).toHaveBeenCalledTimes(1);
      expect(audit.record).toHaveBeenCalledWith({
        tenantId: tenantA,
        action: 'nphies.evidence.read',
        entityType: 'NphiesMessage',
        entityId: unknownMessage,
        actorUserId: user,
        branchId: null,
        after: { hasResponse: false },
      });
      expect(JSON.stringify(audit.record.mock.calls)).not.toContain('Bundle');
    });

    it('a foreign or unknown message is a 404 and reads and audits nothing', async () => {
      const { c, ledger, audit } = build(tenantB, false);
      await expect(
        c.read(unknownMessage, { id: user } as never),
      ).rejects.toMatchObject({
        publicContext: { reason: 'NPHIES_MESSAGE_NOT_FOUND' },
      });
      expect(ledger.loadRequestBytes).not.toHaveBeenCalled();
      expect(audit.record).not.toHaveBeenCalled();
    });

    it('is never cached: no-store, and the private-cache decorator is not on the route', () => {
      const handler = NphiesEvidenceController.prototype.read;
      expect(Reflect.getMetadata(PRIVATE_CACHE_KEY, handler)).toBeUndefined();
      expect(
        Reflect.getMetadata(PRIVATE_CACHE_KEY, NphiesEvidenceController),
      ).toBeUndefined();
      const headers = Reflect.getMetadata('__headers__', handler) as Array<{
        name: string;
        value: string;
      }>;
      expect(headers).toEqual([{ name: 'Cache-Control', value: 'no-store' }]);
      expect(Reflect.getMetadata('permissions', handler)).toEqual([
        'nphies.evidence.read',
      ]);
    });
  });
});
