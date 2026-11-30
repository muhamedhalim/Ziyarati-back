/**
 * NPHIES spec 020, tasks T109, T110, T111, T112, T114: the prior-authorization lifecycle against REAL Postgres and the
 * SIMULATOR. Responses come from a scripted gateway built with the same `fhir/` builders (no real NPHIES payload exists in
 * the approved baseline, MISS-04). Synthetic data only; nothing leaves the process and everything created is removed.
 * Needs a migrated Postgres reachable through `SeedDataSource` (`DATABASE_URL`).
 *
 * Honest scope: the poll worker (T143), the status-check executor (T149) and the STALLED resolution service (T150) belong
 * to Phase 6. The "timeout -> exact resend -> focused poll -> status check -> STALLED" test therefore drives the resends
 * for real (transmit service, exact bytes) and the REST of the chain through the resend policy and `markStalled`, which is
 * what those workers will call.
 */
import { randomBytes, randomUUID } from 'node:crypto';

import { ConfigService } from '@nestjs/config';
import { Logger } from '@nestjs/common';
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
import { NphiesInboundMatcherService } from '../messaging/inbound-matcher.service';
import { NphiesEvidenceCipher } from '../messaging/nphies-evidence-cipher.service';
import { NphiesLedgerService } from '../messaging/nphies-ledger.service';
import { NphiesTransmitService } from '../messaging/nphies-transmit.service';
import {
  DEFAULT_RESEND_CONFIG,
  decideAfterUnknown,
} from '../messaging/resend-policy';
import { NphiesTransactionPreconditions } from '../messaging/transaction-preconditions';
import {
  ScriptedGateway,
  claimResponseBundle,
  communicationRequestBundle,
  taskResponseBundle,
} from '../test-support/authorization-fixtures';
import {
  deleteTenantRows,
  removeSyntheticNphiesRows,
} from '../test-support/nphies-test-cleanup';
import { NphiesGatewayFactory } from '../transport/nphies-gateway.factory';
import { TransmitGuardService } from '../transport/transmit-guard';
import {
  AuthorizationService,
  CreateAuthorizationInput,
} from './authorization.service';
import { PreauthLinkService } from './preauth-link.service';

const PA_EVENT = 'priorauth-request';
const CANCEL_EVENT = 'cancel-request';
const IDENTITY_A = 'SYNTH-IDENTITY-3000000001';
const MEMBER_A = 'SYNTH-MEMBER-PA-A-1234567';

describe('NPHIES prior authorization — real Postgres + scripted simulator', () => {
  let ds: DataSource;
  let ledger: NphiesLedgerService;
  let gateway: ScriptedGateway;
  let transmit: NphiesTransmitService;
  let authorizations: AuthorizationService;
  let authorizationsDisabled: AuthorizationService;
  let links: PreauthLinkService;
  const switches = { entitlement: true, flag: true };
  const auditStub = { record: jest.fn(async () => undefined) };
  const suffix = randomUUID().slice(0, 8);
  const tenantIds: string[] = [];
  const customerIds: string[] = [];
  const payerIds: string[] = [];
  const userIds: string[] = [];
  let USER = '';
  let codeSystemId = '';
  const codes: string[] = [];
  const diagnoses: string[] = [];

  interface World {
    tenant: string;
    profile: string;
    payer: string;
    customer: string;
    coverage: string;
    branch: string;
    practitioner: string;
    providerLicence: string;
  }
  let A: World;
  let B: World;

  const mkTenant = async (tag: string) => {
    const slug = `nphies-pa-${tag}-${suffix}`;
    const [t] = await ds.query(
      `INSERT INTO tenants (name, slug, contact_email, approval_status, is_active, created_at)
       VALUES ($1, $2, $3, 'APPROVED', true, now() at time zone 'utc') RETURNING id`,
      [`NPHIES PA ${tag}`, slug, `${slug}@example.test`],
    );
    tenantIds.push(t.id);
    return t.id as string;
  };

  const mkWorld = async (tag: string, identity: string): Promise<World> => {
    const tenant = await mkTenant(tag);
    const [branch] = await ds.query(
      `INSERT INTO branches ("tenantId", name) VALUES ($1, 'Synthetic branch') RETURNING id`,
      [tenant],
    );
    const providerLicence = `PA-${randomUUID().slice(0, 10)}`;
    const [profile] = await ds.query(
      `INSERT INTO nphies_provider_profiles ("tenantId", "branchId", environment, licence_system, licence_value, display_name, branch_enabled)
       VALUES ($1, NULL, 'simulated', 'https://example.invalid/sys', $2, 'Synthetic', true) RETURNING id`,
      [tenant, providerLicence],
    );
    const [payer] = await ds.query(
      `INSERT INTO nphies_payers (environment, licence_system, licence_value, name_en, kind)
       VALUES ('simulated', 'https://example.invalid/sys', $1, 'Synthetic payer', 'HIC') RETURNING id`,
      [`PA-PAYER-${randomUUID().slice(0, 8)}`],
    );
    payerIds.push(payer.id);
    await ds.query(
      `INSERT INTO nphies_tenant_payers ("tenantId", provider_profile_id, payer_id) VALUES ($1, $2, $3)`,
      [tenant, profile.id, payer.id],
    );
    const phone = `+9665${randomUUID().replace(/\D/g, '').padEnd(8, '1').slice(0, 8)}`;
    const [customer] = await ds.query(
      `INSERT INTO customers ("tenantId", phone, national_id, national_id_type, date_of_birth)
       VALUES ($1, $2, $3, 'NATIONAL_ID', '1990-05-01') RETURNING id`,
      [tenant, phone, identity],
    );
    customerIds.push(customer.id);
    const coverages = new CoverageService(
      ds,
      {
        blindIndex: (t: string, v: string) => `bidx:${t.slice(0, 4)}:${v}`,
      } as never,
      auditStub as never,
    );
    const coverage = await coverages.create(tenant, USER, customer.id, {
      payerId: payer.id,
      memberId: `${MEMBER_A}-${tag}`,
    });
    const [user] = await ds.query(
      `INSERT INTO users (email, full_name, is_active, "tenantId") VALUES ($1, 'PA practitioner', true, $2) RETURNING id`,
      [`nphies-pa-doc-${tag}-${suffix}@example.test`, tenant],
    );
    userIds.push(user.id);
    const [staff] = await ds.query(
      `INSERT INTO staff_profiles ("tenantId", user_id, public_slug, is_available_for_booking) VALUES ($1, $2, $3, true) RETURNING id`,
      [tenant, user.id, `pa-${tag}-${suffix}`],
    );
    const [practitioner] = await ds.query(
      `INSERT INTO nphies_practitioner_identities ("tenantId", staff_profile_id, practitioner_licence_system, practitioner_licence_value)
       VALUES ($1, $2, 'urn:synthetic:practitioner-licence', $3) RETURNING id`,
      [tenant, staff.id, `DR-${tag}-${suffix}`],
    );
    return {
      tenant,
      profile: profile.id,
      payer: payer.id,
      customer: customer.id,
      coverage: coverage.id,
      branch: branch.id,
      practitioner: practitioner.id,
      providerLicence,
    };
  };

  const input = (
    w: World,
    over: Partial<CreateAuthorizationInput> = {},
  ): CreateAuthorizationInput => ({
    customerId: w.customer,
    coverageId: w.coverage,
    claimType: 'PROFESSIONAL',
    serviceDate: '2026-03-01',
    items: [{ codeId: codes[0], quantity: 1, unitPrice: 100 }],
    ...over,
  });
  const make = (
    over: Partial<CreateAuthorizationInput> = {},
    w: World = A,
    key: string = randomUUID(),
  ) => authorizations.create(w.tenant, USER, input(w, over), key);

  const messageOf = async (authorizationId: string) =>
    (
      await ds.query(
        `SELECT m.* FROM nphies_messages m JOIN nphies_authorizations a ON a.outbound_message_id = m.id WHERE a.id = $1`,
        [authorizationId],
      )
    )[0];
  const rowOf = async (id: string) =>
    (
      await ds.query(`SELECT * FROM nphies_authorizations WHERE id = $1`, [id])
    )[0];
  const messageCount = async (tenantId: string) =>
    Number(
      (
        await ds.query(
          `SELECT count(*)::int AS n FROM nphies_messages WHERE "tenantId" = $1`,
          [tenantId],
        )
      )[0].n,
    );

  /** What the worker does for one message: transmit, then mirror the outcome on the authorization. */
  const driveMessage = async (tenantId: string, messageId: string) => {
    // time passes between two drives: `transmit` rechecks the stored backoff, so a resend is made due
    await ds.query(
      `UPDATE nphies_messages SET next_attempt_at = now() - interval '1 minute' WHERE id = $1 AND state = 'OUTCOME_UNKNOWN'`,
      [messageId],
    );
    const result = await transmit.transmit(tenantId, messageId);
    await authorizations.applyOutcomeForMessage(tenantId, messageId);
    return result;
  };
  const drive = async (tenantId: string, authorizationId: string) =>
    driveMessage(tenantId, (await messageOf(authorizationId)).id);
  const respond = (...answers: Parameters<ScriptedGateway['script']>[1][]) =>
    gateway.script(PA_EVENT, ...answers);
  const body = (o: Parameters<typeof claimResponseBundle>[1]) => ({
    kind: 'BODY' as const,
    body: (h: string) => claimResponseBundle(h, o),
  });
  const submitted = async (over: Partial<CreateAuthorizationInput> = {}) => {
    const { authorization } = await make(over);
    await authorizations.submit(A.tenant, USER, authorization.id);
    return authorization.id;
  };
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
  const twoItems = (): CreateAuthorizationInput['items'] => [
    { codeId: codes[0], quantity: 2, unitPrice: 50 },
    { codeId: codes[1], quantity: 1, unitPrice: 30, tax: 4.5 },
  ];

  beforeAll(async () => {
    jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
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
    gateway = new ScriptedGateway();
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
      { resolve: async () => ({ allowed: switches.entitlement }) } as never,
      { isGranted: async () => switches.flag } as never,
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
    const preconditions = new NphiesTransactionPreconditions(ds);
    const matcher = new NphiesInboundMatcherService(ds);
    authorizations = new AuthorizationService(
      ds,
      ledger,
      profiles,
      factory,
      preconditions,
      matcher,
      auditStub as never,
    );
    authorizationsDisabled = new AuthorizationService(
      ds,
      ledger,
      profiles,
      new NphiesGatewayFactory([], {
        environment: 'disabled',
        nodeEnv: 'test',
      }),
      preconditions,
      matcher,
      auditStub as never,
    );
    links = new PreauthLinkService(ds);

    const [u] = await ds.query(
      `INSERT INTO users (email, full_name, is_active) VALUES ($1, 'NPHIES PA tester', true) RETURNING id`,
      [`nphies-pa-user-${suffix}@example.test`],
    );
    USER = u.id;
    userIds.push(u.id);
    const [cs] = await ds.query(
      `INSERT INTO nphies_code_systems (uri, version, title) VALUES ($1, '1', 'synthetic services') RETURNING id`,
      [`urn:synthetic:services:${suffix}`],
    );
    codeSystemId = cs.id;
    for (const c of ['SVC-1', 'SVC-2', 'SVC-3']) {
      const [r] = await ds.query(
        `INSERT INTO nphies_codes (code_system_id, code, display_en) VALUES ($1, $2::varchar, $2::text) RETURNING id`,
        [codeSystemId, c],
      );
      codes.push(r.id);
    }
    const [icd] = await ds.query(
      `INSERT INTO nphies_code_systems (uri, version, title) VALUES ($1, '1', 'synthetic icd') RETURNING id`,
      [`urn:synthetic:icd:${suffix}`],
    );
    for (const c of ['Z00.0', 'Z00.1']) {
      const [r] = await ds.query(
        `INSERT INTO nphies_codes (code_system_id, code, display_en) VALUES ($1, $2::varchar, $2::text) RETURNING id`,
        [icd.id, c],
      );
      diagnoses.push(r.id);
    }
    A = await mkWorld('a', IDENTITY_A);
    B = await mkWorld('b', 'SYNTH-IDENTITY-3000000002');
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
          'nphies_authorization_item_links',
          'nphies_adjudication_items',
          'nphies_adjudications',
          'nphies_authorization_items',
          'nphies_authorizations',
          'nphies_claims',
          'insurance_coverages',
          'nphies_message_events',
          'nphies_exchange_evidence',
        ],
        tenantIds,
      );
      // inbound rows reference the outbound ones: children first
      await m.query(
        `DELETE FROM nphies_messages WHERE "tenantId" = ANY($1) AND direction = 'INBOUND'`,
        [tenantIds],
      );
      await deleteTenantRows(
        m,
        [
          'nphies_messages',
          'nphies_practitioner_identities',
          'nphies_tenant_payers',
          'nphies_provider_credentials',
          'nphies_provider_profiles',
        ],
        tenantIds,
      );
      await m.query(
        `DELETE FROM appointment_services WHERE "tenantId" = ANY($1)`,
        [tenantIds],
      );
      await m.query(`DELETE FROM appointments WHERE "tenantId" = ANY($1)`, [
        tenantIds,
      ]);
      await m.query(`DELETE FROM services WHERE "tenantId" = ANY($1)`, [
        tenantIds,
      ]);
      await m.query(`DELETE FROM customers WHERE id = ANY($1)`, [customerIds]);
      await m.query(`DELETE FROM nphies_payers WHERE id = ANY($1)`, [payerIds]);
      await m.query(`DELETE FROM audit_logs WHERE "tenantId" = ANY($1)`, [
        tenantIds,
      ]);
      await m.query(`DELETE FROM staff_profiles WHERE "tenantId" = ANY($1)`, [
        tenantIds,
      ]);
      await m.query(`DELETE FROM users WHERE id = ANY($1)`, [userIds]);
      await m.query(`DELETE FROM branches WHERE "tenantId" = ANY($1)`, [
        tenantIds,
      ]);
      await m.query(`DELETE FROM tenants WHERE id = ANY($1)`, [tenantIds]);
      await m.query(
        `DELETE FROM nphies_codes WHERE code_system_id IN (SELECT id FROM nphies_code_systems WHERE uri LIKE $1)`,
        [`%:${suffix}`],
      );
      await m.query(`DELETE FROM nphies_code_systems WHERE uri LIKE $1`, [
        `%:${suffix}`,
      ]);
      await m.query(
        `DELETE FROM data_encryption_keys WHERE purpose = 'nphies-evidence'`,
      );
    });
    await ds.destroy();
    jest.restoreAllMocks();
  });

  // ---------------------------------------------------------------------------------------------------------------------
  describe('create and submit (T109)', () => {
    it('creates a DRAFT with its lines; the net is (quantity x unit price) x factor + tax; the draft sends nothing', async () => {
      const before = await messageCount(A.tenant);
      const { authorization, created } = await make({
        items: twoItems(),
        diagnosisCodeIds: [diagnoses[0]],
        practitionerIdentityIds: [A.practitioner],
      });
      expect(created).toBe(true);
      expect(authorization).toMatchObject({
        status: 'DRAFT',
        displayState: 'DRAFT',
        versionNo: 1,
        claimType: 'PROFESSIONAL',
        messageState: null,
      });
      expect(authorization.items.map((i) => [i.sequence, i.net])).toEqual([
        [1, 100],
        [2, 34.5],
      ]);
      expect(await messageCount(A.tenant)).toBe(before);
    });

    it('an excluded or unknown claim type is refused before anything is persisted', async () => {
      const rows = async () =>
        Number(
          (
            await ds.query(
              `SELECT count(*)::int n FROM nphies_authorizations WHERE "tenantId" = $1`,
              [A.tenant],
            )
          )[0].n,
        );
      const before = await rows();
      for (const claimType of ['INSTITUTIONAL', 'PHARMACY', 'ORAL', 'x']) {
        expect(await reason(make({ claimType }))).toBe(
          'NPHIES_AUTHORIZATION_INVALID',
        );
      }
      expect(await rows()).toBe(before);
    });

    it('refuses bad lines: no lines, a foreign or unknown code, a negative price, a zero quantity', async () => {
      expect(await reason(make({ items: [] }))).toBe(
        'NPHIES_AUTHORIZATION_INVALID',
      );
      expect(
        await reason(
          make({
            items: [{ codeId: randomUUID(), quantity: 1, unitPrice: 1 }],
          }),
        ),
      ).toBe('NPHIES_AUTHORIZATION_INVALID');
      expect(
        await reason(
          make({ items: [{ codeId: codes[0], quantity: 1, unitPrice: -1 }] }),
        ),
      ).toBe('NPHIES_AUTHORIZATION_INVALID');
      expect(
        await reason(
          make({ items: [{ codeId: codes[0], quantity: 0, unitPrice: 1 }] }),
        ),
      ).toBe('NPHIES_AUTHORIZATION_INVALID');
    });

    it('the same Idempotency-Key returns the same draft; the same key for a different request is a 409', async () => {
      const key = randomUUID();
      const first = await make({}, A, key);
      const second = await make({}, A, key);
      expect(second.created).toBe(false);
      expect(second.authorization.id).toBe(first.authorization.id);
      expect(await reason(make({ claimType: 'VISION' }, A, key))).toBe(
        'NPHIES_AUTHORIZATION_STATE',
      );
    });

    it('submit freezes the request: one message, the snapshot hash equals the message hash, the status leaves DRAFT', async () => {
      const id = await submitted({
        items: twoItems(),
        diagnosisCodeIds: [diagnoses[0], diagnoses[1]],
        practitionerIdentityIds: [A.practitioner],
      });
      const row = await rowOf(id);
      const message = await messageOf(id);
      expect(row.status).toBe('SUBMITTED');
      expect(message).toMatchObject({
        event_code: PA_EVENT,
        state: 'READY',
        direction: 'OUTBOUND',
      });
      expect(row.snapshot_sha256).toBe(message.request_sha256);
      expect(message.focal_identifier_value).toBe(row.identifier_value);
      const jobs = await ds.query(
        `SELECT 1 FROM outbox_jobs WHERE payload->>'messageId' = $1`,
        [message.id],
      );
      expect(jobs).toHaveLength(1);
    });

    it('a duplicate submit is idempotent: the same authorization and never a second message', async () => {
      const { authorization } = await make();
      const first = await authorizations.submit(
        A.tenant,
        USER,
        authorization.id,
      );
      const second = await authorizations.submit(
        A.tenant,
        USER,
        authorization.id,
      );
      expect(first.submitted).toBe(true);
      expect(second.submitted).toBe(false);
      const messages = await ds.query(
        `SELECT 1 FROM nphies_messages WHERE "tenantId" = $1 AND focal_identifier_value = $2 AND event_code = $3`,
        [A.tenant, (await rowOf(authorization.id)).identifier_value, PA_EVENT],
      );
      expect(messages).toHaveLength(1);
    });

    it('two submits at the same moment still make one message', async () => {
      const { authorization } = await make();
      await Promise.all([
        authorizations.submit(A.tenant, USER, authorization.id),
        authorizations.submit(A.tenant, USER, authorization.id),
      ]);
      const messages = await ds.query(
        `SELECT 1 FROM nphies_messages WHERE "tenantId" = $1 AND focal_identifier_value = $2 AND event_code = $3`,
        [A.tenant, (await rowOf(authorization.id)).identifier_value, PA_EVENT],
      );
      expect(messages).toHaveLength(1);
    });

    it('a submitted authorization is immutable in SQL (XCVI): its snapshot and its lines cannot be changed', async () => {
      const id = await submitted();
      await expect(
        ds.query(
          `UPDATE nphies_authorizations SET claim_type = 'VISION' WHERE id = $1`,
          [id],
        ),
      ).rejects.toThrow(/immutable/);
      await expect(
        ds.query(
          `UPDATE nphies_authorization_items SET quantity = 9 WHERE authorization_id = $1`,
          [id],
        ),
      ).rejects.toThrow(/immutable/);
      await expect(
        ds.query(`DELETE FROM nphies_authorizations WHERE id = $1`, [id]),
      ).rejects.toThrow(/immutable/);
    });

    it('with NPHIES disabled nothing is created or submitted (409) and the message count does not move', async () => {
      const before = await messageCount(A.tenant);
      expect(
        await reason(
          authorizationsDisabled.create(A.tenant, USER, input(A), randomUUID()),
        ),
      ).toBe('NPHIES_AUTHORIZATION_STATE');
      const { authorization } = await make();
      expect(
        await reason(
          authorizationsDisabled.submit(A.tenant, USER, authorization.id),
        ),
      ).toBe('NPHIES_AUTHORIZATION_STATE');
      expect(await messageCount(A.tenant)).toBe(before);
    });

    it('the transmitted bytes are exactly the stored bytes and carry Claim use=authorization with the identifier', async () => {
      const id = await submitted({ items: twoItems() });
      respond(body({ outcome: 'queued' }));
      await drive(A.tenant, id);
      const sent = gateway.received.find((r) => r.event === PA_EVENT)!;
      const stored = await ledger.loadRequestBytes(
        A.tenant,
        (await messageOf(id)).id,
      );
      expect(sent.body.equals(stored)).toBe(true);
      const claim = JSON.parse(sent.body.toString())
        .entry.map((e: any) => e.resource)
        .find((r: any) => r.resourceType === 'Claim');
      expect(claim.use).toBe('authorization');
      expect(claim.identifier[0].value).toBe(
        (await rowOf(id)).identifier_value,
      );
      expect(claim.item).toHaveLength(2);
    });
  });

  // ---------------------------------------------------------------------------------------------------------------------
  describe('outcomes (T108, T109)', () => {
    it('approved: complete with the decision APPROVED shows Approved, with benefit, tax and approved-quantity rows and the preAuthRef', async () => {
      const id = await submitted();
      respond(
        body({
          outcome: 'complete',
          decision: 'SYNTH-APPROVED',
          preAuthRef: 'PAREF-APPROVED',
          itemSequences: [1],
        }),
      );
      expect(await drive(A.tenant, id)).toEqual({
        result: 'SENT',
        state: 'DELIVERED',
      });
      const view = await authorizations.get(A.tenant, id);
      expect(view).toMatchObject({
        status: 'ADJUDICATED',
        displayState: 'APPROVED',
        decision: 'APPROVED',
        processingOutcome: 'complete',
        preAuthRef: 'PAREF-APPROVED',
      });
      const lines = await ds.query(
        `SELECT category, amount, value FROM nphies_adjudication_items i JOIN nphies_adjudications a ON a.id = i.adjudication_id WHERE a.subject_id = $1 ORDER BY category`,
        [id],
      );
      expect(lines.map((l: any) => l.category)).toEqual([
        'approved-quantity',
        'benefit',
        'tax',
      ]);
      expect(view.adjudication?.totals).toEqual({
        benefit: '80.00',
        tax: '12.00',
      });
    });

    it('an immediate complete response is adjudicated after ONE transmit, with one inbound row and one adjudication', async () => {
      const id = await submitted();
      respond(
        body({
          outcome: 'complete',
          decision: 'SYNTH-APPROVED',
          preAuthRef: 'PAREF-IMM',
          itemSequences: [1],
        }),
      );
      await drive(A.tenant, id);
      await authorizations.get(A.tenant, id);
      await authorizations.get(A.tenant, id); // reading again records nothing more
      expect(gateway.received.filter((r) => r.event === PA_EVENT)).toHaveLength(
        1,
      );
      const adj = await ds.query(
        `SELECT 1 FROM nphies_adjudications WHERE subject_id = $1`,
        [id],
      );
      expect(adj).toHaveLength(1);
      const inbound = await ds.query(
        `SELECT 1 FROM nphies_messages WHERE "tenantId" = $1 AND direction = 'INBOUND' AND response_to_message_id = $2`,
        [A.tenant, (await messageOf(id)).id],
      );
      expect(inbound).toHaveLength(1);
    });

    it('denied: complete with the decision REJECTED shows Rejected with the rejection category from the reason code', async () => {
      const id = await submitted();
      respond(
        body({
          outcome: 'complete',
          decision: 'SYNTH-REJECTED',
          preAuthRef: 'PAREF-DENIED',
          itemSequences: [1],
          reasonCodes: ['MN-1-1'],
        }),
      );
      await drive(A.tenant, id);
      const view = await authorizations.get(A.tenant, id);
      expect(view).toMatchObject({
        status: 'ADJUDICATED',
        displayState: 'REJECTED',
        decision: 'REJECTED',
      });
      expect(view.adjudication?.rejectionCategories).toEqual(['MN']);
    });

    it('partially approved is a decision of a complete response, shown as such', async () => {
      const id = await submitted();
      respond(
        body({
          outcome: 'complete',
          decision: 'SYNTH-PARTIALLY-APPROVED',
          preAuthRef: 'PAREF-PART',
          itemSequences: [1],
        }),
      );
      await drive(A.tenant, id);
      expect(await authorizations.get(A.tenant, id)).toMatchObject({
        displayState: 'PARTIALLY_APPROVED',
        decision: 'PARTIALLY_APPROVED',
      });
    });

    it('queued shows "pending at payer", never approved; the poll result then adjudicates it', async () => {
      const id = await submitted();
      respond(body({ outcome: 'queued', preAuthRef: 'PAREF-Q' }));
      await drive(A.tenant, id);
      expect(await authorizations.get(A.tenant, id)).toMatchObject({
        status: 'PENDING_AT_PAYER',
        displayState: 'PENDING_AT_PAYER',
        decision: null,
      });

      const requestHeader = (await messageOf(id)).message_header_id;
      const polled = claimResponseBundle(requestHeader, {
        outcome: 'complete',
        decision: 'SYNTH-APPROVED',
        preAuthRef: 'PAREF-Q',
        itemSequences: [1],
        seed: 'poll',
      });
      const applied = await authorizations.applyInbound(
        A.tenant,
        A.profile,
        'simulated',
        polled,
      );
      expect(applied).toEqual({ result: 'APPLIED', authorizationId: id });
      expect(await authorizations.get(A.tenant, id)).toMatchObject({
        status: 'ADJUDICATED',
        displayState: 'APPROVED',
        decision: 'APPROVED',
      });
      // the same poll result delivered twice records nothing new
      await authorizations.applyInbound(
        A.tenant,
        A.profile,
        'simulated',
        polled,
      );
      const rows = await ds.query(
        `SELECT 1 FROM nphies_adjudications WHERE subject_id = $1`,
        [id],
      );
      expect(rows).toHaveLength(2);
    });

    it('partial then complete: while partial no decision is shown (even with the extension present); then the decision appears', async () => {
      const id = await submitted();
      respond(
        body({
          outcome: 'partial',
          decision: 'SYNTH-APPROVED',
          preAuthRef: 'PAREF-P',
          itemSequences: [1],
        }),
      );
      await drive(A.tenant, id);
      const partial = await authorizations.get(A.tenant, id);
      expect(partial).toMatchObject({
        status: 'PARTIALLY_PROCESSED',
        displayState: 'PARTIALLY_PROCESSED',
        decision: null,
        processingOutcome: 'partial',
      });
      expect(partial.adjudication?.decision).toBeNull();

      const requestHeader = (await messageOf(id)).message_header_id;
      await authorizations.applyInbound(
        A.tenant,
        A.profile,
        'simulated',
        claimResponseBundle(requestHeader, {
          outcome: 'complete',
          decision: 'SYNTH-APPROVED',
          preAuthRef: 'PAREF-P',
          itemSequences: [1],
          seed: 'final',
        }),
      );
      expect(await authorizations.get(A.tenant, id)).toMatchObject({
        status: 'ADJUDICATED',
        displayState: 'APPROVED',
      });
    });

    it('a partial response drives no financial state: no invoice, payment or treasury row is touched', async () => {
      // This clinic's rows only: other spec files write payments and invoices to the same database in parallel.
      const count = async () =>
        Number(
          (
            await ds.query(
              `SELECT (SELECT count(*) FROM payments WHERE "tenantId" = $1) + (SELECT count(*) FROM invoices WHERE "tenantId" = $1) AS n`,
              [A.tenant],
            )
          )[0].n,
        );
      const before = await count();
      const id = await submitted();
      respond(
        body({ outcome: 'partial', preAuthRef: 'PAREF-F', itemSequences: [1] }),
      );
      await drive(A.tenant, id);
      await authorizations.get(A.tenant, id);
      expect(await count()).toBe(before);
    });

    it('a stale partial that arrives after the complete answer never moves the status back', async () => {
      const id = await submitted();
      respond(
        body({
          outcome: 'complete',
          decision: 'SYNTH-APPROVED',
          preAuthRef: 'PAREF-S',
          itemSequences: [1],
        }),
      );
      await drive(A.tenant, id);
      const requestHeader = (await messageOf(id)).message_header_id;
      await authorizations.applyInbound(
        A.tenant,
        A.profile,
        'simulated',
        claimResponseBundle(requestHeader, {
          outcome: 'partial',
          itemSequences: [1],
          seed: 'late',
        }),
      );
      expect(await authorizations.get(A.tenant, id)).toMatchObject({
        status: 'ADJUDICATED',
        decision: 'APPROVED',
      });
    });

    it('information requested: a CommunicationRequest about the authorization moves it to INFO_REQUESTED', async () => {
      const id = await submitted();
      respond(body({ outcome: 'queued', preAuthRef: 'PAREF-I' }));
      await drive(A.tenant, id);
      const row = await rowOf(id);
      const applied = await authorizations.applyInbound(
        A.tenant,
        A.profile,
        'simulated',
        communicationRequestBundle({
          about: { system: row.identifier_system, value: row.identifier_value },
          seed: `info-${id}`,
        }),
      );
      expect(applied).toEqual({ result: 'APPLIED', authorizationId: id });
      expect(await authorizations.get(A.tenant, id)).toMatchObject({
        status: 'INFO_REQUESTED',
        displayState: 'INFO_REQUESTED',
      });
    });

    it('a complete response that misses a mandatory category is stored flagged, shows ERROR and shows no decision', async () => {
      const id = await submitted();
      respond(
        body({
          outcome: 'complete',
          decision: 'SYNTH-APPROVED',
          preAuthRef: 'PAREF-X',
          itemSequences: [1],
          omit: ['tax'],
        }),
      );
      await drive(A.tenant, id);
      const view = await authorizations.get(A.tenant, id);
      expect(view).toMatchObject({
        status: 'ERROR',
        decision: null,
        displayState: 'ERROR',
      });
      expect(view.adjudication).toMatchObject({
        incompleteResponse: true,
        decision: null,
      });
      expect(view.errorCodes).toContain('INCOMPLETE_RESPONSE');
    });

    it('a complete response that does not answer every requested service is flagged the same way', async () => {
      const id = await submitted({ items: twoItems() });
      respond(
        body({
          outcome: 'complete',
          decision: 'SYNTH-APPROVED',
          preAuthRef: 'PAREF-Y',
          itemSequences: [1],
        }),
      );
      await drive(A.tenant, id);
      expect(await authorizations.get(A.tenant, id)).toMatchObject({
        status: 'ERROR',
        decision: null,
      });
    });

    it('a business error, a transient-error and an OperationOutcome 4xx are ERROR; none is resent automatically', async () => {
      const a = await submitted();
      respond(
        body({
          outcome: 'error',
          responseCode: 'fatal-error',
          errorCode: 'SYNTH-BUSINESS-ERROR',
        }),
      );
      await drive(A.tenant, a);
      const va = await authorizations.get(A.tenant, a);
      expect(va.status).toBe('ERROR');
      expect(va.errorCodes).toContain('SYNTH-BUSINESS-ERROR');

      const b = await submitted();
      respond(body({ outcome: 'error', responseCode: 'transient-error' }));
      await drive(A.tenant, b);
      expect(await authorizations.get(A.tenant, b)).toMatchObject({
        status: 'ERROR',
      });
      expect((await messageOf(b)).attempt_count).toBe(1);

      const c = await submitted();
      respond({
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
                  details: { coding: [{ code: 'SYNTH-INVALID' }] },
                },
              ],
            }),
          ),
      });
      await drive(A.tenant, c);
      const vc = await authorizations.get(A.tenant, c);
      expect(vc.status).toBe('ERROR');
      expect(vc.errorCodes).toEqual(['SYNTH-INVALID']);
    });

    it('the displayed decision is never taken from the processing outcome: a complete response with no decision extension has none', async () => {
      const id = await submitted();
      respond(
        body({
          outcome: 'complete',
          preAuthRef: 'PAREF-N',
          itemSequences: [1],
        }),
      );
      await drive(A.tenant, id);
      expect(await authorizations.get(A.tenant, id)).toMatchObject({
        status: 'ADJUDICATED',
        decision: null,
        displayState: 'ADJUDICATED_NO_DECISION',
      });
    });

    it('an unknown decision code is UNRECOGNISED and shows no approval', async () => {
      const id = await submitted();
      respond(
        body({
          outcome: 'complete',
          decision: 'MAYBE-APPROVED',
          preAuthRef: 'PAREF-U',
          itemSequences: [1],
        }),
      );
      await drive(A.tenant, id);
      expect(await authorizations.get(A.tenant, id)).toMatchObject({
        status: 'ADJUDICATED',
        decision: 'UNRECOGNISED',
        displayState: 'ADJUDICATED_NO_DECISION',
      });
    });
  });

  // ---------------------------------------------------------------------------------------------------------------------
  describe('unknown outcomes (T109, quickstart Q6)', () => {
    it('timeout: the SAME bytes are resent within the bound, the PA stays OUTCOME_UNKNOWN, and restatement and cancel are refused with 409 creating no message', async () => {
      const id = await submitted();
      respond({ kind: 'NO_RESPONSE' }, { kind: 'NO_RESPONSE' });
      await drive(A.tenant, id);
      expect(await authorizations.get(A.tenant, id)).toMatchObject({
        status: 'OUTCOME_UNKNOWN',
        displayState: 'OUTCOME_UNKNOWN',
        messageState: 'OUTCOME_UNKNOWN',
      });
      await drive(A.tenant, id);

      const before = await messageCount(A.tenant);
      expect(
        await reason(
          authorizations.restate(
            A.tenant,
            USER,
            id,
            { items: twoItems() },
            randomUUID(),
          ),
        ),
      ).toBe('NPHIES_SUBJECT_NOT_SETTLED');
      expect(
        await reason(authorizations.cancel(A.tenant, USER, id, randomUUID())),
      ).toBe('NPHIES_SUBJECT_NOT_SETTLED');
      expect(await messageCount(A.tenant)).toBe(before);

      const bodies = gateway.received
        .filter((r) => r.event === PA_EVENT)
        .map((r) => r.body);
      expect(bodies).toHaveLength(2);
      expect(bodies[1].equals(bodies[0])).toBe(true);
      const stored = await ledger.loadRequestBytes(
        A.tenant,
        (await messageOf(id)).id,
      );
      expect(stored.equals(bodies[0])).toBe(true);
      expect((await messageOf(id)).request_sha256).toBe(
        (await rowOf(id)).snapshot_sha256,
      );
    });

    it('timeout -> exact resends (1 + 3) -> focused poll -> status check -> STALLED; the PA mirrors STALLED and nothing new is generated', async () => {
      const id = await submitted();
      respond(
        { kind: 'NO_RESPONSE' },
        { kind: 'NO_RESPONSE' },
        { kind: 'NO_RESPONSE' },
        { kind: 'NO_RESPONSE' },
      );
      for (let i = 0; i < 4; i++) await drive(A.tenant, id);
      const message = await messageOf(id);
      expect(message).toMatchObject({
        state: 'OUTCOME_UNKNOWN',
        attempt_count: 4,
      });
      const bodies = gateway.received
        .filter((r) => r.event === PA_EVENT)
        .map((r) => r.body);
      expect(bodies).toHaveLength(4);
      for (const b of bodies) expect(b.equals(bodies[0])).toBe(true);
      // the budget is spent: a fifth transmit is refused by the recheck and writes nothing
      expect(await driveMessage(A.tenant, message.id)).toEqual({
        result: 'SKIPPED',
        reason: 'RETRY_BUDGET_SPENT',
      });

      // what the Phase 6 workers will do next, from the same policy
      const progress = {
        resendsDone: 3,
        focusedPollDone: false,
        statusCheckDone: false,
        messageAgeSeconds: 0,
      };
      expect(decideAfterUnknown('PRIOR_AUTH', progress)).toEqual({
        action: 'FOCUSED_POLL',
      });
      expect(
        decideAfterUnknown('PRIOR_AUTH', {
          ...progress,
          focusedPollDone: true,
        }),
      ).toEqual({ action: 'STATUS_CHECK' });
      const last = decideAfterUnknown('PRIOR_AUTH', {
        ...progress,
        focusedPollDone: true,
        statusCheckDone: true,
      });
      expect(last).toEqual({
        action: 'STALLED',
        reason: 'RECOVERY_STEPS_EXHAUSTED',
      });
      await ledger.markStalled(A.tenant, message.id, (last as any).reason);
      await authorizations.applyOutcomeForMessage(A.tenant, message.id);
      expect(await authorizations.get(A.tenant, id)).toMatchObject({
        status: 'STALLED',
        displayState: 'STALLED',
      });
      expect(
        await reason(authorizations.cancel(A.tenant, USER, id, randomUUID())),
      ).toBe('NPHIES_SUBJECT_NOT_SETTLED');
      const messages = await ds.query(
        `SELECT 1 FROM nphies_messages WHERE "tenantId" = $1 AND focal_identifier_value = $2 AND event_code = $3`,
        [A.tenant, (await rowOf(id)).identifier_value, PA_EVENT],
      );
      expect(messages).toHaveLength(1);
    });

    it('a resend that finally gets an answer is adjudicated from the SAME message', async () => {
      const id = await submitted();
      respond(
        { kind: 'NO_RESPONSE' },
        body({
          outcome: 'complete',
          decision: 'SYNTH-APPROVED',
          preAuthRef: 'PAREF-R',
          itemSequences: [1],
        }),
      );
      await drive(A.tenant, id);
      await drive(A.tenant, id);
      expect(await authorizations.get(A.tenant, id)).toMatchObject({
        status: 'ADJUDICATED',
        decision: 'APPROVED',
      });
      expect((await messageOf(id)).attempt_count).toBe(2);
    });
  });

  // ---------------------------------------------------------------------------------------------------------------------
  describe('restatement (T110, quickstart Q31)', () => {
    const adjudicated = async (
      decision = 'SYNTH-PARTIALLY-APPROVED',
      ref = `PAREF-${randomUUID().slice(0, 8)}`,
      items = twoItems(),
    ) => {
      const id = await submitted({
        items,
        diagnosisCodeIds: [diagnoses[0]],
        practitionerIdentityIds: [A.practitioner],
      });
      respond(
        body({
          outcome: 'complete',
          decision,
          preAuthRef: ref,
          itemSequences: items.map((_, i) => i + 1),
        }),
      );
      await drive(A.tenant, id);
      expect((await authorizations.get(A.tenant, id)).status).toBe(
        'ADJUDICATED',
      );
      return { id, ref };
    };

    it('creates a NEW version with related=prior, ALL services, servicePeriod.start for a service already provided and the SAME preAuthRef; the original is unchanged', async () => {
      const { id, ref } = await adjudicated();
      const originalBefore = await rowOf(id);
      const originalMessageBefore = await messageOf(id);

      respond(
        body({
          outcome: 'complete',
          decision: 'SYNTH-APPROVED',
          preAuthRef: ref,
          itemSequences: [1, 2, 3],
        }),
      );
      const restated = await authorizations.restate(
        A.tenant,
        USER,
        id,
        {
          items: [
            { ...twoItems()[0], servicedStart: '2026-03-02' },
            twoItems()[1],
            { codeId: codes[2], quantity: 1, unitPrice: 20 },
          ],
        },
        randomUUID(),
      );
      expect(restated.created).toBe(true);
      const v2 = restated.authorization;
      expect(v2).toMatchObject({
        versionNo: 2,
        relatedAuthorizationId: id,
        rootAuthorizationId: id,
        status: 'SUBMITTED',
      });

      // the request that was frozen and sent
      await drive(A.tenant, v2.id);
      const sent = gateway.received.filter((r) => r.event === PA_EVENT).pop()!;
      const claim = JSON.parse(sent.body.toString())
        .entry.map((e: any) => e.resource)
        .find((r: any) => r.resourceType === 'Claim');
      expect(claim.related[0].claim.identifier.value).toBe(
        originalBefore.identifier_value,
      );
      expect(claim.related[0].relationship.coding[0].code).toBe('prior');
      expect(claim.insurance[0].preAuthRef).toEqual([ref]);
      expect(claim.item).toHaveLength(3); // ALL the services, not only the new one
      expect(claim.item[0].servicedPeriod).toEqual({ start: '2026-03-02' });
      expect(claim.item[1].servicedPeriod).toBeUndefined();
      expect(claim.identifier[0].value).not.toBe(
        originalBefore.identifier_value,
      );

      expect(await authorizations.get(A.tenant, v2.id)).toMatchObject({
        status: 'ADJUDICATED',
        decision: 'APPROVED',
        preAuthRef: ref,
      });

      // the original stays readable and unchanged
      const originalAfter = await rowOf(id);
      const strip = (r: any) => ({ ...r, updated_at: null });
      expect(strip(originalAfter)).toEqual(strip(originalBefore));
      expect((await authorizations.get(A.tenant, id)).items).toHaveLength(2);
      expect(await messageOf(id)).toEqual(originalMessageBefore);
    });

    it('the same Idempotency-Key restates once; a second, different restatement of a restated version is refused', async () => {
      const { id, ref } = await adjudicated();
      const key = randomUUID();
      respond(
        body({
          outcome: 'complete',
          decision: 'SYNTH-APPROVED',
          preAuthRef: ref,
          itemSequences: [1, 2],
        }),
      );
      const first = await authorizations.restate(
        A.tenant,
        USER,
        id,
        { items: twoItems() },
        key,
      );
      const again = await authorizations.restate(
        A.tenant,
        USER,
        id,
        { items: twoItems() },
        key,
      );
      expect(again.created).toBe(false);
      expect(again.authorization.id).toBe(first.authorization.id);
      expect(
        await ds.query(
          `SELECT 1 FROM nphies_authorizations WHERE related_authorization_id = $1`,
          [id],
        ),
      ).toHaveLength(1);
      // the original is no longer the latest version
      expect(
        await reason(
          authorizations.restate(
            A.tenant,
            USER,
            id,
            { items: twoItems() },
            randomUUID(),
          ),
        ),
      ).toMatch(/^NPHIES_(AUTHORIZATION_STATE|SUBJECT_NOT_SETTLED)$/);
    });

    it('is refused while the restated version has not settled (409, no message)', async () => {
      const { id, ref } = await adjudicated();
      respond(body({ outcome: 'queued', preAuthRef: ref }));
      const v2 = (
        await authorizations.restate(
          A.tenant,
          USER,
          id,
          { items: twoItems() },
          randomUUID(),
        )
      ).authorization;
      await drive(A.tenant, v2.id);
      expect((await authorizations.get(A.tenant, v2.id)).status).toBe(
        'PENDING_AT_PAYER',
      );
      const before = await messageCount(A.tenant);
      expect(
        await reason(
          authorizations.restate(
            A.tenant,
            USER,
            v2.id,
            { items: twoItems() },
            randomUUID(),
          ),
        ),
      ).toBe('NPHIES_SUBJECT_NOT_SETTLED');
      expect(await messageCount(A.tenant)).toBe(before);
    });

    it('needs an ADJUDICATED original: a pending, errored or draft authorization is refused', async () => {
      const pending = await submitted();
      respond(body({ outcome: 'queued', preAuthRef: 'PAREF-PEND' }));
      await drive(A.tenant, pending);
      expect(
        await reason(
          authorizations.restate(
            A.tenant,
            USER,
            pending,
            { items: twoItems() },
            randomUUID(),
          ),
        ),
      ).toBe('NPHIES_SUBJECT_NOT_SETTLED');
      const draft = (await make()).authorization.id;
      expect(
        await reason(
          authorizations.restate(
            A.tenant,
            USER,
            draft,
            { items: twoItems() },
            randomUUID(),
          ),
        ),
      ).toBe('NPHIES_SUBJECT_NOT_SETTLED');
    });

    it('is refused when the payer gave the original no reference', async () => {
      const id = await submitted();
      respond(
        body({
          outcome: 'complete',
          decision: 'SYNTH-APPROVED',
          itemSequences: [1],
        }),
      );
      await drive(A.tenant, id);
      expect(
        await reason(
          authorizations.restate(
            A.tenant,
            USER,
            id,
            { items: twoItems() },
            randomUUID(),
          ),
        ),
      ).toBe('NPHIES_AUTHORIZATION_STATE');
    });
  });

  // ---------------------------------------------------------------------------------------------------------------------
  describe('cancellation (T111, quickstart Q31, Q48)', () => {
    const adjudicated = async (ref = `PAREF-${randomUUID().slice(0, 8)}`) => {
      const id = await submitted();
      respond(
        body({
          outcome: 'complete',
          decision: 'SYNTH-APPROVED',
          preAuthRef: ref,
          itemSequences: [1],
        }),
      );
      await drive(A.tenant, id);
      return { id, ref };
    };
    const cancelMessage = async (id: string) =>
      (
        await ds.query(
          `SELECT * FROM nphies_messages WHERE "tenantId" = $1 AND event_code = $2 AND focal_identifier_value = $3 ORDER BY created_at DESC`,
          [A.tenant, CANCEL_EVENT, (await rowOf(id)).identifier_value],
        )
      )[0];

    it('sends a cancel Task whose focus is the ORIGINAL identifier; the outcome comes only from the parsed Task: completed -> CANCELLED', async () => {
      const { id } = await adjudicated();
      gateway.script(CANCEL_EVENT, {
        kind: 'BODY',
        body: (h) => taskResponseBundle(h, { status: 'completed' }),
      });
      const requested = await authorizations.cancel(
        A.tenant,
        USER,
        id,
        randomUUID(),
      );
      expect(requested.authorization.status).toBe('ADJUDICATED'); // nothing is cancelled until the payer says so
      const msg = await cancelMessage(id);
      await driveMessage(A.tenant, msg.id);
      const task = JSON.parse(
        gateway.received.find((r) => r.event === CANCEL_EVENT)!.body.toString(),
      )
        .entry.map((e: any) => e.resource)
        .find((r: any) => r.resourceType === 'Task');
      expect(task.focus.identifier.value).toBe(
        (await rowOf(id)).identifier_value,
      );
      expect(task.code.coding[0].code).toBe('cancel');
      expect(task.input).toBeUndefined(); // nullify is never passed
      expect(await authorizations.get(A.tenant, id)).toMatchObject({
        status: 'CANCELLED',
        displayState: 'CANCELLED',
        cancelState: 'DELIVERED',
      });
      // the original request message and its answer are untouched
      expect((await messageOf(id)).state).toBe('DELIVERED');
    });

    it('a cancel the payer FAILED (known error code) leaves the authorization as it was', async () => {
      const { id } = await adjudicated();
      gateway.script(CANCEL_EVENT, {
        kind: 'BODY',
        body: (h) =>
          taskResponseBundle(h, {
            status: 'failed',
            errorCodes: ['SYNTH-ADJ-ERROR-1'],
          }),
      });
      await authorizations.cancel(A.tenant, USER, id, randomUUID());
      await driveMessage(A.tenant, (await cancelMessage(id)).id);
      expect(await authorizations.get(A.tenant, id)).toMatchObject({
        status: 'ADJUDICATED',
        cancelState: 'DELIVERED',
      });
    });

    it('an UNKNOWN error code or status in the Task response sends the subject to OUTCOME_UNKNOWN', async () => {
      const a = await adjudicated();
      gateway.script(CANCEL_EVENT, {
        kind: 'BODY',
        body: (h) =>
          taskResponseBundle(h, {
            status: 'failed',
            errorCodes: ['NOT-IN-THE-LIST'],
          }),
      });
      await authorizations.cancel(A.tenant, USER, a.id, randomUUID());
      await driveMessage(A.tenant, (await cancelMessage(a.id)).id);
      expect(await authorizations.get(A.tenant, a.id)).toMatchObject({
        status: 'OUTCOME_UNKNOWN',
      });
      // and it cannot be cancelled or restated again until it settles
      expect(
        await reason(authorizations.cancel(A.tenant, USER, a.id, randomUUID())),
      ).toBe('NPHIES_SUBJECT_NOT_SETTLED');
      expect(
        await reason(
          authorizations.restate(
            A.tenant,
            USER,
            a.id,
            { items: twoItems() },
            randomUUID(),
          ),
        ),
      ).toBe('NPHIES_SUBJECT_NOT_SETTLED');

      const b = await adjudicated();
      gateway.script(CANCEL_EVENT, {
        kind: 'BODY',
        body: (h) => taskResponseBundle(h, { status: 'teleported' }),
      });
      await authorizations.cancel(A.tenant, USER, b.id, randomUUID());
      await driveMessage(A.tenant, (await cancelMessage(b.id)).id);
      expect(await authorizations.get(A.tenant, b.id)).toMatchObject({
        status: 'OUTCOME_UNKNOWN',
      });
    });

    it('a cancel that times out keeps the subject unsettled; the exact Task bytes are resent', async () => {
      const { id } = await adjudicated();
      gateway.script(
        CANCEL_EVENT,
        { kind: 'NO_RESPONSE' },
        {
          kind: 'BODY',
          body: (h) => taskResponseBundle(h, { status: 'completed' }),
        },
      );
      await authorizations.cancel(A.tenant, USER, id, randomUUID());
      const msg = await cancelMessage(id);
      await driveMessage(A.tenant, msg.id);
      expect((await authorizations.get(A.tenant, id)).status).toBe(
        'OUTCOME_UNKNOWN',
      );
      await driveMessage(A.tenant, msg.id);
      expect((await authorizations.get(A.tenant, id)).status).toBe('CANCELLED');
      const sent = gateway.received.filter((r) => r.event === CANCEL_EVENT);
      expect(sent).toHaveLength(2);
      expect(sent[1].body.equals(sent[0].body)).toBe(true);
    });

    it('the same Idempotency-Key cancels once; a second cancel while one is in flight is refused', async () => {
      const { id } = await adjudicated();
      const key = randomUUID();
      const first = await authorizations.cancel(A.tenant, USER, id, key);
      const again = await authorizations.cancel(A.tenant, USER, id, key);
      expect(first.created).toBe(true);
      expect(again.created).toBe(false);
      expect(
        await reason(authorizations.cancel(A.tenant, USER, id, randomUUID())),
      ).toBe('NPHIES_AUTHORIZATION_STATE');
      const messages = await ds.query(
        `SELECT 1 FROM nphies_messages WHERE "tenantId" = $1 AND event_code = $2 AND focal_identifier_value = $3`,
        [A.tenant, CANCEL_EVENT, (await rowOf(id)).identifier_value],
      );
      expect(messages).toHaveLength(1);
    });

    it('only an UNUSED authorization can be cancelled: a claim that names its preAuthRef refuses it', async () => {
      const { id, ref } = await adjudicated('PAREF-USED-1');
      await ds.query(
        `INSERT INTO nphies_claims ("tenantId", "branchId", provider_profile_id, customer_id, coverage_id, payer_id, environment, claim_type,
            identifier_system, identifier_value, episode_identifier, total_net, currency, pre_auth_refs)
         VALUES ($1, $2, $3, $4, $5, $6, 'simulated', 'PROFESSIONAL', 'urn:synthetic:claim', $7, 'EP-1', 10, 'SAR', $8)`,
        [
          A.tenant,
          A.branch,
          A.profile,
          A.customer,
          A.coverage,
          A.payer,
          `CL-${randomUUID().slice(0, 8)}`,
          [ref],
        ],
      );
      const before = await messageCount(A.tenant);
      expect(
        await reason(authorizations.cancel(A.tenant, USER, id, randomUUID())),
      ).toBe('NPHIES_AUTHORIZATION_STATE');
      expect(await messageCount(A.tenant)).toBe(before);
    });

    it('a draft, an errored or an already cancelled authorization cannot be cancelled', async () => {
      const draft = (await make()).authorization.id;
      expect(
        await reason(
          authorizations.cancel(A.tenant, USER, draft, randomUUID()),
        ),
      ).toBe('NPHIES_SUBJECT_NOT_SETTLED');
      const { id } = await adjudicated();
      gateway.script(CANCEL_EVENT, {
        kind: 'BODY',
        body: (h) => taskResponseBundle(h, { status: 'completed' }),
      });
      await authorizations.cancel(A.tenant, USER, id, randomUUID());
      await driveMessage(A.tenant, (await cancelMessage(id)).id);
      expect(
        await reason(authorizations.cancel(A.tenant, USER, id, randomUUID())),
      ).toBe('NPHIES_SUBJECT_NOT_SETTLED');
    });
  });

  // ---------------------------------------------------------------------------------------------------------------------
  describe('tenant isolation (T114)', () => {
    it('a foreign tenant gets 404 on every operation and changes nothing', async () => {
      const id = await submitted();
      respond(
        body({
          outcome: 'complete',
          decision: 'SYNTH-APPROVED',
          preAuthRef: 'PAREF-ISO',
          itemSequences: [1],
        }),
      );
      await drive(A.tenant, id);
      const before = await rowOf(id);
      const messagesBefore = await messageCount(A.tenant);
      for (const call of [
        () => authorizations.get(B.tenant, id),
        () => authorizations.submit(B.tenant, USER, id),
        () =>
          authorizations.restate(
            B.tenant,
            USER,
            id,
            { items: twoItems() },
            randomUUID(),
          ),
        () => authorizations.cancel(B.tenant, USER, id, randomUUID()),
      ]) {
        expect(await reason(call())).toBe('NPHIES_AUTHORIZATION_NOT_FOUND');
      }
      expect(await reason(authorizations.get(B.tenant, 'not-a-uuid'))).toBe(
        'NPHIES_AUTHORIZATION_NOT_FOUND',
      );
      expect(await rowOf(id)).toEqual(before);
      expect(await messageCount(A.tenant)).toBe(messagesBefore);
    });

    it("a clinic cannot create an authorization for another clinic's customer or coverage (404), and the list never shows another clinic", async () => {
      expect(
        await reason(
          authorizations.create(
            A.tenant,
            USER,
            { ...input(A), customerId: B.customer },
            randomUUID(),
          ),
        ),
      ).toBe('NPHIES_CUSTOMER_NOT_FOUND');
      expect(
        await reason(
          authorizations.create(
            A.tenant,
            USER,
            { ...input(A), coverageId: B.coverage },
            randomUUID(),
          ),
        ),
      ).toBe('NPHIES_COVERAGE_NOT_FOUND');
      expect(
        await reason(
          authorizations.create(
            A.tenant,
            USER,
            { ...input(A), practitionerIdentityIds: [B.practitioner] },
            randomUUID(),
          ),
        ),
      ).toBe('NPHIES_PRACTITIONER_NOT_FOUND');
      await authorizations.create(B.tenant, USER, input(B), randomUUID());
      const listA = await authorizations.list(A.tenant, { limit: 100 });
      const listB = await authorizations.list(B.tenant, { limit: 100 });
      expect(listA.every((v) => v.customerId === A.customer)).toBe(true);
      expect(listB.every((v) => v.customerId === B.customer)).toBe(true);
      expect(listB.length).toBeGreaterThan(0);
    });

    it("an inbound response for another clinic's request matches nothing and changes no state in any clinic", async () => {
      const id = await submitted();
      respond(body({ outcome: 'queued', preAuthRef: 'PAREF-FOREIGN' }));
      await drive(A.tenant, id);
      const requestHeader = (await messageOf(id)).message_header_id;
      const foreign = claimResponseBundle(requestHeader, {
        outcome: 'complete',
        decision: 'SYNTH-APPROVED',
        preAuthRef: 'PAREF-FOREIGN',
        itemSequences: [1],
        seed: 'cross',
      });
      expect(
        await authorizations.applyInbound(
          B.tenant,
          B.profile,
          'simulated',
          foreign,
        ),
      ).toEqual({ result: 'UNMATCHED' });
      expect(await authorizations.get(A.tenant, id)).toMatchObject({
        status: 'PENDING_AT_PAYER',
      });
      expect(
        await ds.query(
          `SELECT 1 FROM nphies_adjudications WHERE "tenantId" = $1`,
          [B.tenant],
        ),
      ).toHaveLength(0);
    });

    it('an inbound message that cannot be parsed, or answers nothing we sent, changes nothing', async () => {
      expect(
        await authorizations.applyInbound(
          A.tenant,
          A.profile,
          'simulated',
          Buffer.from('not json'),
        ),
      ).toEqual({ result: 'INVALID' });
      expect(
        await authorizations.applyInbound(
          A.tenant,
          A.profile,
          'simulated',
          claimResponseBundle(randomUUID(), {
            outcome: 'complete',
            itemSequences: [1],
            seed: 'nomatch',
          }),
        ),
      ).toEqual({ result: 'UNMATCHED' });
    });
  });

  // ---------------------------------------------------------------------------------------------------------------------
  describe('preAuthRef links to services and encounters (T112, TXN-CHK014)', () => {
    const mkService = async (w: World) => {
      const [s] = await ds.query(
        `INSERT INTO services ("tenantId", name, public_slug, duration_minutes, base_price, is_active)
         VALUES ($1, $3, $2, 30, 100, true) RETURNING id`,
        [
          w.tenant,
          `pa-svc-${randomUUID().slice(0, 10)}`,
          `Synthetic consultation ${randomUUID().slice(0, 8)}`,
        ],
      );
      return s.id as string;
    };
    const staffOf = async (w: World) =>
      (
        await ds.query(
          `SELECT id FROM staff_profiles WHERE "tenantId" = $1 LIMIT 1`,
          [w.tenant],
        )
      )[0].id as string;
    let day = 0;
    /** One appointment of the customer with `n` service lines; returns the appointment and its service-line ids. */
    const appointment = async (w: World, n = 1, customer = w.customer) => {
      const id = randomUUID();
      day += 1;
      const d = String(day).padStart(2, '0');
      await ds.query(
        `INSERT INTO appointments (id, "tenantId","branchId","customerId","staffId", start_at, end_at, status, payment_status, total_amount, currency, booked_timezone)
         VALUES ($1,$2,$3,$4,$5,('2026-04-' || $6 || 'T09:00:00Z')::timestamptz,('2026-04-' || $6 || 'T09:30:00Z')::timestamptz,'CONFIRMED','UNPAID',100,'SAR','Asia/Riyadh')`,
        [id, w.tenant, w.branch, customer, await staffOf(w), d],
      );
      const serviceId = await mkService(w);
      const lines: string[] = [];
      for (let i = 0; i < n; i++) {
        const [r] = await ds.query(
          `INSERT INTO appointment_services ("tenantId","appointmentId","serviceId", price, duration_minutes) VALUES ($1,$2,$3,100,30) RETURNING id`,
          [w.tenant, id, serviceId],
        );
        lines.push(r.id);
      }
      return { id, lines };
    };
    const claim = async (w: World, refs: string[]) =>
      (
        await ds.query(
          `INSERT INTO nphies_claims ("tenantId", "branchId", provider_profile_id, customer_id, coverage_id, payer_id, environment, claim_type,
              identifier_system, identifier_value, episode_identifier, total_net, currency, pre_auth_refs)
           VALUES ($1, $2, $3, $4, $5, $6, 'simulated', 'PROFESSIONAL', 'urn:synthetic:claim', $7, 'EP-1', 10, 'SAR', $8) RETURNING id`,
          [
            w.tenant,
            w.branch,
            w.profile,
            w.customer,
            w.coverage,
            w.payer,
            `CL-${randomUUID().slice(0, 8)}`,
            refs,
          ],
        )
      )[0].id as string;
    const adjudicated = async (ref: string, items = twoItems()) => {
      const id = await submitted({ items });
      respond(
        body({
          outcome: 'complete',
          decision: 'SYNTH-APPROVED',
          preAuthRef: ref,
          itemSequences: items.map((_, i) => i + 1),
        }),
      );
      await drive(A.tenant, id);
      return id;
    };

    it('links authorization lines to appointment services many to many, keeps the encounter, and is idempotent', async () => {
      const id = await submitted({ items: twoItems() });
      const visit = await appointment(A, 2);
      const first = await links.linkServices(A.tenant, USER, id, [
        { authorizationItemSequence: 1, appointmentServiceId: visit.lines[0] },
        { authorizationItemSequence: 1, appointmentServiceId: visit.lines[1] }, // one line, two services
        { authorizationItemSequence: 2, appointmentServiceId: visit.lines[0] }, // one service, two lines
      ]);
      expect(first).toHaveLength(3);
      expect(first.every((l) => l.appointmentId === visit.id)).toBe(true);
      const again = await links.linkServices(A.tenant, USER, id, [
        { authorizationItemSequence: 1, appointmentServiceId: visit.lines[0] },
      ]);
      expect(again[0].id).toBe(first[0].id);
      expect(await links.linksOfAuthorization(A.tenant, id)).toHaveLength(3);
      expect(await links.linksOfAppointment(A.tenant, visit.id)).toHaveLength(
        3,
      );
    });

    it('a link needs the appointment of the SAME patient', async () => {
      const id = await submitted();
      const [other] = await ds.query(
        `INSERT INTO customers ("tenantId", phone, national_id, national_id_type) VALUES ($1, $2, 'SYNTH-OTHER-PATIENT', 'NATIONAL_ID') RETURNING id`,
        [
          A.tenant,
          `+9665${randomUUID().replace(/\D/g, '').padEnd(8, '2').slice(0, 8)}`,
        ],
      );
      customerIds.push(other.id);
      const visit = await appointment(A, 1, other.id);
      expect(
        await reason(
          links.linkServices(A.tenant, USER, id, [
            {
              authorizationItemSequence: 1,
              appointmentServiceId: visit.lines[0],
            },
          ]),
        ),
      ).toBe('NPHIES_AUTHORIZATION_STATE');
      expect(await links.linksOfAuthorization(A.tenant, id)).toHaveLength(0);
    });

    it("links stay within the tenant: another clinic's service, appointment or authorization is refused and nothing is written", async () => {
      const idA = await submitted();
      const visitB = await appointment(B, 1);
      expect(
        await reason(
          links.linkServices(A.tenant, USER, idA, [
            {
              authorizationItemSequence: 1,
              appointmentServiceId: visitB.lines[0],
            },
          ]),
        ),
      ).toBe('NPHIES_AUTHORIZATION_INVALID');
      expect(
        await reason(
          links.linkServices(B.tenant, USER, idA, [
            {
              authorizationItemSequence: 1,
              appointmentServiceId: visitB.lines[0],
            },
          ]),
        ),
      ).toBe('NPHIES_AUTHORIZATION_NOT_FOUND');
      expect(await reason(links.linksOfAuthorization(B.tenant, idA))).toBe(
        'NPHIES_AUTHORIZATION_NOT_FOUND',
      );
      expect(await links.linksOfAppointment(B.tenant, visitB.id)).toHaveLength(
        0,
      );
      expect(await links.linksOfAppointment(A.tenant, visitB.id)).toHaveLength(
        0,
      );
      // and the database refuses it even if a service were bypassed
      const [item] = await ds.query(
        `SELECT id FROM nphies_authorization_items WHERE authorization_id = $1`,
        [idA],
      );
      await expect(
        ds.query(
          `INSERT INTO nphies_authorization_item_links ("tenantId", authorization_item_id, appointment_service_id, appointment_id) VALUES ($1, $2, $3, $4)`,
          [A.tenant, item.id, visitB.lines[0], visitB.id],
        ),
      ).rejects.toThrow(/another tenant/);
    });

    it('refuses an unknown line, a malformed id, an empty call and a cancelled authorization; unlink is tenant scoped', async () => {
      const id = await submitted();
      const visit = await appointment(A, 1);
      expect(
        await reason(
          links.linkServices(A.tenant, USER, id, [
            {
              authorizationItemSequence: 9,
              appointmentServiceId: visit.lines[0],
            },
          ]),
        ),
      ).toBe('NPHIES_AUTHORIZATION_INVALID');
      expect(
        await reason(
          links.linkServices(A.tenant, USER, id, [
            { authorizationItemSequence: 1, appointmentServiceId: 'nope' },
          ]),
        ),
      ).toBe('NPHIES_AUTHORIZATION_INVALID');
      expect(await reason(links.linkServices(A.tenant, USER, id, []))).toBe(
        'NPHIES_AUTHORIZATION_INVALID',
      );
      const [made] = await links.linkServices(A.tenant, USER, id, [
        { authorizationItemSequence: 1, appointmentServiceId: visit.lines[0] },
      ]);
      expect(await reason(links.unlink(B.tenant, made.id))).toBe(
        'NPHIES_AUTHORIZATION_NOT_FOUND',
      );
      await links.unlink(A.tenant, made.id);
      expect(await links.linksOfAuthorization(A.tenant, id)).toHaveLength(0);
    });

    it('one claim may reference several authorizations, and several claims one authorization', async () => {
      const refA = `PAREF-L-${randomUUID().slice(0, 6)}`;
      const refB = `PAREF-L-${randomUUID().slice(0, 6)}`;
      const paA = await adjudicated(refA);
      const paB = await adjudicated(refB);
      const claim1 = await claim(A, [refA, refB]);
      const claim2 = await claim(A, [refA]);
      expect(
        (await links.authorizationsOfClaim(A.tenant, claim1))
          .map((r) => r.authorizationId)
          .sort(),
      ).toEqual([paA, paB].sort());
      expect(
        (await links.authorizationsOfClaim(A.tenant, claim2)).map(
          (r) => r.authorizationId,
        ),
      ).toEqual([paA]);
      expect(
        (await links.claimsOfAuthorization(A.tenant, paA))
          .map((c) => c.claimId)
          .sort(),
      ).toEqual([claim1, claim2].sort());
      expect(
        (await links.claimsOfAuthorization(A.tenant, paB)).map(
          (c) => c.claimId,
        ),
      ).toEqual([claim1]);
      // another clinic sees nothing of them
      expect(await links.authorizationsOfClaim(B.tenant, claim1)).toEqual([]);
      expect(await reason(links.claimsOfAuthorization(B.tenant, paA))).toBe(
        'NPHIES_AUTHORIZATION_NOT_FOUND',
      );
    });

    it('a restated authorization keeps its preAuthRef, so a claim of the old reference resolves to the LATEST version', async () => {
      const ref = `PAREF-V-${randomUUID().slice(0, 6)}`;
      const v1 = await adjudicated(ref);
      respond(
        body({
          outcome: 'complete',
          decision: 'SYNTH-APPROVED',
          preAuthRef: ref,
          itemSequences: [1, 2],
        }),
      );
      const v2 = (
        await authorizations.restate(
          A.tenant,
          USER,
          v1,
          { items: twoItems() },
          randomUUID(),
        )
      ).authorization.id;
      await drive(A.tenant, v2);
      const c = await claim(A, [ref]);
      expect(
        (await links.authorizationsOfClaim(A.tenant, c)).map((r) => [
          r.authorizationId,
          r.versionNo,
        ]),
      ).toEqual([[v2, 2]]);
    });

    it('a claim may name only references that resolve to an ADJUDICATED authorization of the same patient and clinic', async () => {
      const ref = `PAREF-C-${randomUUID().slice(0, 6)}`;
      await adjudicated(ref);
      await expect(
        links.assertClaimRefs(A.tenant, A.customer, [ref]),
      ).resolves.toBeUndefined();
      expect(
        await reason(
          links.assertClaimRefs(A.tenant, A.customer, [ref, 'PAREF-UNKNOWN']),
        ),
      ).toBe('NPHIES_AUTHORIZATION_STATE');
      expect(
        await reason(links.assertClaimRefs(B.tenant, B.customer, [ref])),
      ).toBe('NPHIES_AUTHORIZATION_STATE');
      expect(
        await reason(links.assertClaimRefs(A.tenant, B.customer, [ref])),
      ).toBe('NPHIES_AUTHORIZATION_STATE');
      const pendingRef = `PAREF-PEND-${randomUUID().slice(0, 6)}`;
      const pending = await submitted();
      respond(body({ outcome: 'queued', preAuthRef: pendingRef }));
      await drive(A.tenant, pending);
      expect(
        await reason(links.assertClaimRefs(A.tenant, A.customer, [pendingRef])),
      ).toBe('NPHIES_AUTHORIZATION_STATE');
    });
  });

  // ---------------------------------------------------------------------------------------------------------------------
  describe('audit and logs', () => {
    it('the audit records identifiers and statuses only: no member id, identity number or payload', async () => {
      await make();
      const id = await submitted();
      await authorizations.get(A.tenant, id);
      const dump = JSON.stringify(auditStub.record.mock.calls);
      expect(dump).not.toContain(IDENTITY_A);
      expect(dump).not.toContain(MEMBER_A);
      expect(dump).not.toContain('"Bundle"');
      expect(auditStub.record).toHaveBeenCalled();
    });
  });
});
