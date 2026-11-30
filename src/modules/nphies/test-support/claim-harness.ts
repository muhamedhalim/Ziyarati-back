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
import { AuthorizationService } from '../authorization/authorization.service';
import { AdjudicationService } from '../claims/adjudication.service';
import { ClaimSnapshotService } from '../claims/claim-snapshot.service';
import { ClaimService } from '../claims/claim.service';
import { NphiesCredentialService } from '../config/credential.service';
import { NphiesProviderProfileService } from '../config/provider-profile.service';
import { CoverageService } from '../coverage/coverage.service';
import { EligibilityService } from '../coverage/eligibility.service';
import { CommunicationService } from '../communication/communication.service';
import {
  NphiesInboundMatcherService,
  NphiesQuarantineService,
} from '../messaging/inbound-matcher.service';
import { NphiesInboundService } from '../messaging/nphies-inbound.service';
import { NphiesOutcomeMirrorService } from '../messaging/nphies-outcome-mirror.service';
import { PollService } from '../messaging/poll.service';
import { StalledResolutionService } from '../messaging/stalled-resolution.service';
import { ClaimSettlementService } from '../payments/claim-settlement.service';
import { PaymentNoticeService } from '../payments/payment-notice.service';
import { ReconciliationService } from '../payments/reconciliation.service';
import { NphiesEvidenceCipher } from '../messaging/nphies-evidence-cipher.service';
import { NphiesLedgerService } from '../messaging/nphies-ledger.service';
import { NphiesTransmitService } from '../messaging/nphies-transmit.service';
import { DEFAULT_RESEND_CONFIG } from '../messaging/resend-policy';
import { NphiesTransactionPreconditions } from '../messaging/transaction-preconditions';
import { NphiesGatewayFactory } from '../transport/nphies-gateway.factory';
import { NphiesGatewayProvider } from '../transport/nphies-gateway.provider.interface';
import { MetricsService } from '../../../metrics/metrics.service';
import { TransmitGuardService } from '../transport/transmit-guard';
import { ScriptedGateway, claimResponseBundle } from './authorization-fixtures';
import {
  deleteTenantRows,
  removeSyntheticNphiesRows,
} from './nphies-test-cleanup';

export interface ClaimWorld {
  tenant: string;
  profile: string;
  payer: string;
  /** The licence values the scripted payer and clinic use in message headers. */
  payerLicence: string;
  profileLicence: string;
  customer: string;
  coverage: string;
  branch: string;
  staff: string;
  practitioner: string;
  /** One service mapped to a code for PROFESSIONAL and DENTAL. */
  serviceId: string;
  codeId: string;
  diagnosisId: string;
}

/**
 * Real-Postgres harness shared by the claim specs (T123, T129, T130): disposable data only, the scripted simulator, no
 * `.env`. `claims` runs against the simulator; `claimsOba` and `claimsDisabled` are the same service behind another process
 * setting, to prove the D-PS-01 refusal.
 */
export class ClaimHarness {
  ds!: DataSource;
  ledger!: NphiesLedgerService;
  gateway = new ScriptedGateway();
  transmit!: NphiesTransmitService;
  claims!: ClaimService;
  authorizations!: AuthorizationService;
  eligibility!: EligibilityService;
  claimsOba!: ClaimService;
  claimsProduction!: ClaimService;
  claimsDisabled!: ClaimService;
  /** Phase 6 services, all behind the simulator factory. */
  settlement!: ClaimSettlementService;
  reconciliations!: ReconciliationService;
  notices!: PaymentNoticeService;
  communications!: CommunicationService;
  inbound!: NphiesInboundService;
  polls!: PollService;
  stalled!: StalledResolutionService;
  mirror!: NphiesOutcomeMirrorService;
  quarantine!: NphiesQuarantineService;
  /** A fake object store that keeps what was uploaded and can refuse a read (an unscanned file). */
  storageObjects = new Map<string, Buffer>();
  storageRefuseReads = false;
  preconditions!: NphiesTransactionPreconditions;
  switches = { entitlement: true, flag: true };
  /** T199: a real MetricsService (own registry), so the PHI scan reads the real metric output. */
  metrics = new MetricsService();
  auditStub = { record: jest.fn(async () => undefined) };
  suffix = randomUUID().slice(0, 8);
  tenantIds: string[] = [];
  customerIds: string[] = [];
  payerIds: string[] = [];
  userIds: string[] = [];
  USER = '';
  private dayCounter = new Map<string, number>();
  private codeSystemId = '';
  private icdSystemId = '';

  async start(): Promise<void> {
    jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    this.ds = await SeedDataSource.initialize();
    const ds = this.ds;
    const encryption = new EncryptionService(
      new ConfigService({
        CREDENTIALS_ENCRYPTION_KEY: randomBytes(32).toString('base64'),
      }),
    );
    encryption.onModuleInit();
    const cipher = new NphiesEvidenceCipher(
      new ConfigService({
        NPHIES_EVIDENCE_LOCAL_KEK: randomBytes(32).toString('base64'),
      }),
      ds,
      encryption,
    );
    this.ledger = new NphiesLedgerService(ds, cipher);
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
      {
        resolve: async () => ({ allowed: this.switches.entitlement }),
      } as never,
      { isGranted: async () => this.switches.flag } as never,
      settings,
    );
    const factory = new NphiesGatewayFactory([this.gateway], settings);
    this.transmit = new NphiesTransmitService(
      this.ledger,
      guard,
      factory,
      credentials,
      { ...DEFAULT_RESEND_CONFIG, maxResends: 3 },
      5000,
      this.metrics,
    );
    const profiles = new NphiesProviderProfileService(
      ds.getRepository(NphiesProviderProfile),
      audit,
    );
    this.preconditions = new NphiesTransactionPreconditions(ds);
    const matcher = new NphiesInboundMatcherService(ds);
    const build = (f: NphiesGatewayFactory) =>
      new ClaimService(
        ds,
        this.ledger,
        profiles,
        f,
        this.preconditions,
        matcher,
        new ClaimSnapshotService(ds),
        new AdjudicationService(ds, this.ledger),
        this.auditStub as never,
      );
    this.claims = build(factory);
    this.authorizations = new AuthorizationService(
      ds,
      this.ledger,
      profiles,
      factory,
      this.preconditions,
      matcher,
      this.auditStub as never,
    );
    this.quarantine = new NphiesQuarantineService(ds);
    this.settlement = new ClaimSettlementService(ds);
    this.reconciliations = new ReconciliationService(
      ds,
      this.ledger,
      this.quarantine,
      this.settlement,
      this.auditStub as never,
    );
    this.notices = new PaymentNoticeService(
      ds,
      this.ledger,
      factory,
      this.auditStub as never,
    );
    const storage = {
      upload: jest.fn(async (i: { tenantId: string; buffer: Buffer }) => {
        const storageKey = `${i.tenantId}/nphies_communication/${randomUUID()}.bin`;
        this.storageObjects.set(storageKey, i.buffer);
        return { storageKey };
      }),
      downloadObject: jest.fn(async (key: string) => {
        if (this.storageRefuseReads) throw new Error('not scanned');
        const b = this.storageObjects.get(key);
        if (!b) throw new Error('missing');
        return b;
      }),
    };
    this.communications = new CommunicationService(
      ds,
      this.ledger,
      this.quarantine,
      this.claims,
      this.authorizations,
      factory,
      storage as never,
      this.auditStub as never,
    );
    this.inbound = new NphiesInboundService(
      ds,
      this.ledger,
      this.quarantine,
      this.claims,
      this.authorizations,
      this.communications,
      this.reconciliations,
      cipher,
    );
    this.polls = new PollService(
      ds,
      this.ledger,
      this.transmit,
      factory,
      this.inbound,
    );
    this.stalled = new StalledResolutionService(
      ds,
      this.polls,
      this.auditStub as never,
    );
    this.mirror = new NphiesOutcomeMirrorService(
      this.ledger,
      this.claims,
      this.notices,
      this.communications,
      this.polls,
    );
    this.eligibility = new EligibilityService(
      ds,
      this.ledger,
      profiles,
      factory,
      this.auditStub as never,
    );
    const refused = (environment: 'oba' | 'production') =>
      ({
        environment,
        transmit: async () => {
          throw new Error('nothing may be sent');
        },
      }) as unknown as NphiesGatewayProvider;
    this.claimsOba = build(
      new NphiesGatewayFactory([refused('oba')], {
        environment: 'oba',
        nodeEnv: 'test',
      }),
    );
    this.claimsProduction = build(
      new NphiesGatewayFactory([refused('production')], {
        environment: 'production',
        nodeEnv: 'test',
      }),
    );
    this.claimsDisabled = build(
      new NphiesGatewayFactory([], {
        environment: 'disabled',
        nodeEnv: 'test',
      }),
    );

    const [u] = await ds.query(
      `INSERT INTO users (email, full_name, is_active) VALUES ($1, 'NPHIES claim tester', true) RETURNING id`,
      [`nphies-claim-user-${this.suffix}@example.test`],
    );
    this.USER = u.id;
    this.userIds.push(u.id);
    const [cs] = await ds.query(
      `INSERT INTO nphies_code_systems (uri, version, title) VALUES ($1, '1', 'synthetic services') RETURNING id`,
      [`urn:synthetic:claim-services:${this.suffix}`],
    );
    this.codeSystemId = cs.id;
    const [icd] = await ds.query(
      `INSERT INTO nphies_code_systems (uri, version, title) VALUES ($1, '1', 'synthetic icd') RETURNING id`,
      [`urn:synthetic:claim-icd:${this.suffix}`],
    );
    this.icdSystemId = icd.id;
  }

  async mkWorld(tag: string, identity: string): Promise<ClaimWorld> {
    const ds = this.ds;
    const slug = `nphies-cl-${tag}-${this.suffix}`;
    const [t] = await ds.query(
      `INSERT INTO tenants (name, slug, contact_email, approval_status, is_active, created_at)
       VALUES ($1, $2, $3, 'APPROVED', true, now() at time zone 'utc') RETURNING id`,
      [`NPHIES claim ${tag}`, slug, `${slug}@example.test`],
    );
    const tenant: string = t.id;
    this.tenantIds.push(tenant);
    const [branch] = await ds.query(
      `INSERT INTO branches ("tenantId", name) VALUES ($1, 'Synthetic branch') RETURNING id`,
      [tenant],
    );
    const profileLicence = `CL-${randomUUID().slice(0, 10)}`;
    const payerLicence = `CL-PAYER-${randomUUID().slice(0, 8)}`;
    const [profile] = await ds.query(
      `INSERT INTO nphies_provider_profiles ("tenantId", "branchId", environment, licence_system, licence_value, display_name, branch_enabled)
       VALUES ($1, NULL, 'simulated', 'urn:ziyarati:simulated:claim-harness-system', $2, 'Synthetic', true) RETURNING id`,
      [tenant, profileLicence],
    );
    const [payer] = await ds.query(
      `INSERT INTO nphies_payers (environment, licence_system, licence_value, name_en, kind)
       VALUES ('simulated', 'urn:ziyarati:simulated:claim-harness-system', $1, 'Synthetic payer', 'HIC') RETURNING id`,
      [payerLicence],
    );
    this.payerIds.push(payer.id);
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
    this.customerIds.push(customer.id);
    const coverages = new CoverageService(
      ds,
      {
        blindIndex: (tn: string, v: string) => `bidx:${tn.slice(0, 4)}:${v}`,
      } as never,
      this.auditStub as never,
    );
    const coverage = await coverages.create(tenant, this.USER, customer.id, {
      payerId: payer.id,
      memberId: `SYNTH-MEMBER-CL-${tag}-1234567`,
    });
    const [user] = await ds.query(
      `INSERT INTO users (email, full_name, is_active, "tenantId") VALUES ($1, 'Claim practitioner', true, $2) RETURNING id`,
      [`nphies-claim-doc-${tag}-${this.suffix}@example.test`, tenant],
    );
    this.userIds.push(user.id);
    const [staff] = await ds.query(
      `INSERT INTO staff_profiles ("tenantId", user_id, public_slug, is_available_for_booking) VALUES ($1, $2, $3, true) RETURNING id`,
      [tenant, user.id, `cl-${tag}-${this.suffix}`],
    );
    const [practitioner] = await ds.query(
      `INSERT INTO nphies_practitioner_identities ("tenantId", staff_profile_id, practitioner_licence_system, practitioner_licence_value)
       VALUES ($1, $2, 'urn:synthetic:practitioner-licence', $3) RETURNING id`,
      [tenant, staff.id, `DR-CL-${tag}-${this.suffix}`],
    );
    const [service] = await ds.query(
      `INSERT INTO services ("tenantId", name, public_slug, duration_minutes, base_price, is_active)
       VALUES ($1, $3, $2, 30, 100, true) RETURNING id`,
      [
        tenant,
        `cl-svc-${randomUUID().slice(0, 10)}`,
        `Synthetic consultation ${randomUUID().slice(0, 8)}`,
      ],
    );
    const [code] = await ds.query(
      `INSERT INTO nphies_codes (code_system_id, code, display_en) VALUES ($1, $2::varchar, $2::text) RETURNING id`,
      [this.codeSystemId, `SVC-${tag}-${randomUUID().slice(0, 6)}`],
    );
    for (const type of ['PROFESSIONAL', 'DENTAL']) {
      await ds.query(
        `INSERT INTO nphies_code_mappings ("tenantId", service_id, code_id, claim_type) VALUES ($1, $2, $3, $4)`,
        [tenant, service.id, code.id, type],
      );
    }
    const [dx] = await ds.query(
      `INSERT INTO nphies_codes (code_system_id, code, display_en) VALUES ($1, $2::varchar, $2::text) RETURNING id`,
      [this.icdSystemId, `Z${randomUUID().slice(0, 4)}`],
    );
    return {
      tenant,
      profile: profile.id,
      payer: payer.id,
      payerLicence,
      profileLicence,
      customer: customer.id,
      coverage: coverage.id,
      branch: branch.id,
      staff: staff.id,
      practitioner: practitioner.id,
      serviceId: service.id,
      codeId: code.id,
      diagnosisId: dx.id,
    };
  }

  /** An appointment with `n` service lines of `price` each, on its own day (the staff schedule excludes overlaps). */
  async appointment(
    w: ClaimWorld,
    n = 1,
    price = 100,
    status = 'COMPLETED',
  ): Promise<{ id: string; lines: string[] }> {
    const day = (this.dayCounter.get(w.tenant) ?? 0) + 1;
    this.dayCounter.set(w.tenant, day);
    const month = 1 + Math.floor((day - 1) / 27);
    const d = String(((day - 1) % 27) + 1).padStart(2, '0');
    const id = randomUUID();
    await this.ds.query(
      `INSERT INTO appointments (id, "tenantId","branchId","customerId","staffId", start_at, end_at, status, payment_status, total_amount, currency, booked_timezone)
       VALUES ($1,$2,$3,$4,$5,('2027-' || $6 || '-' || $7 || 'T09:00:00Z')::timestamptz,('2027-' || $6 || '-' || $7 || 'T09:30:00Z')::timestamptz,$8,'UNPAID',$9,'SAR','Asia/Riyadh')`,
      [
        id,
        w.tenant,
        w.branch,
        w.customer,
        w.staff,
        String(month).padStart(2, '0'),
        d,
        status,
        price * n,
      ],
    );
    const lines: string[] = [];
    for (let i = 0; i < n; i++) {
      const [r] = await this.ds.query(
        `INSERT INTO appointment_services ("tenantId","appointmentId","serviceId", price, duration_minutes) VALUES ($1,$2,$3,$4,30) RETURNING id`,
        [w.tenant, id, w.serviceId, price],
      );
      lines.push(r.id);
    }
    return { id, lines };
  }

  /** What the worker does for one message: transmit, then mirror the outcome on the claim. */
  async driveMessage(tenantId: string, messageId: string) {
    await this.ds.query(
      `UPDATE nphies_messages SET next_attempt_at = now() - interval '1 minute' WHERE id = $1 AND state = 'OUTCOME_UNKNOWN'`,
      [messageId],
    );
    const result = await this.transmit.transmit(tenantId, messageId);
    await this.eligibility.applyOutcomeForMessage(tenantId, messageId);
    await this.authorizations.applyOutcomeForMessage(tenantId, messageId);
    await this.claims.applyOutcomeForMessage(tenantId, messageId);
    await this.mirror.applyOutcomeForMessage(tenantId, messageId);
    return result;
  }

  /** An ADJUDICATED prior authorization with a preAuthRef (the scripted payer approves it). */
  async adjudicatedAuthorization(
    w: ClaimWorld,
    preAuthRef: string,
  ): Promise<string> {
    const { authorization } = await this.authorizations.create(
      w.tenant,
      this.USER,
      {
        customerId: w.customer,
        coverageId: w.coverage,
        claimType: 'PROFESSIONAL',
        serviceDate: '2027-01-05',
        items: [{ codeId: w.codeId, quantity: 1, unitPrice: 100 }],
      },
      randomUUID(),
    );
    await this.authorizations.submit(w.tenant, this.USER, authorization.id);
    const [row] = await this.ds.query(
      `SELECT outbound_message_id FROM nphies_authorizations WHERE id = $1`,
      [authorization.id],
    );
    this.gateway.script('priorauth-request', {
      kind: 'BODY',
      body: (h: string) =>
        claimResponseBundle(h, {
          outcome: 'complete',
          decision: 'SYNTH-APPROVED',
          preAuthRef,
          itemSequences: [1],
        }),
    });
    await this.transmit.transmit(w.tenant, row.outbound_message_id);
    await this.authorizations.applyOutcomeForMessage(
      w.tenant,
      row.outbound_message_id,
    );
    return authorization.id;
  }

  async messageOf(claimId: string) {
    return (
      await this.ds.query(
        `SELECT m.* FROM nphies_messages m JOIN nphies_claims c ON c.outbound_message_id = m.id WHERE c.id = $1`,
        [claimId],
      )
    )[0];
  }

  async rowOf(claimId: string) {
    return (
      await this.ds.query(`SELECT * FROM nphies_claims WHERE id = $1`, [
        claimId,
      ])
    )[0];
  }

  async messageCount(tenantId: string): Promise<number> {
    return Number(
      (
        await this.ds.query(
          `SELECT count(*)::int AS n FROM nphies_messages WHERE "tenantId" = $1`,
          [tenantId],
        )
      )[0].n,
    );
  }

  async reason(p: Promise<unknown>): Promise<string> {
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
  }

  async stop(): Promise<void> {
    const ds = this.ds;
    await removeSyntheticNphiesRows(ds, async (m) => {
      await m.query(
        `DELETE FROM outbox_jobs WHERE payload->>'tenantId' = ANY($1)`,
        [this.tenantIds],
      );
      await m.query(
        `UPDATE nphies_claims SET related_claim_id = NULL WHERE "tenantId" = ANY($1)`,
        [this.tenantIds],
      );
      await deleteTenantRows(
        m,
        [
          'nphies_eligibility_checks',
          'nphies_payment_notices',
          'nphies_reconciliation_allocations',
          'nphies_payment_reconciliations',
          'nphies_communications',
          'nphies_quarantine',
          'nphies_poll_runs',
          'nphies_adjudication_items',
          'nphies_adjudications',
          'nphies_claim_items',
          'nphies_claim_diagnoses',
          'nphies_supporting_info',
          'nphies_claims',
          'nphies_authorization_item_links',
          'nphies_authorization_items',
          'nphies_authorizations',
          'insurance_coverages',
          'nphies_message_events',
          'nphies_exchange_evidence',
        ],
        this.tenantIds,
      );
      await m.query(
        `DELETE FROM nphies_messages WHERE "tenantId" = ANY($1) AND direction = 'INBOUND'`,
        [this.tenantIds],
      );
      await deleteTenantRows(
        m,
        [
          'nphies_messages',
          'nphies_code_mappings',
          'nphies_practitioner_identities',
          'nphies_tenant_payers',
          'nphies_provider_credentials',
          'nphies_provider_profiles',
        ],
        this.tenantIds,
      );
      await m.query(`DELETE FROM invoice_items WHERE "tenantId" = ANY($1)`, [
        this.tenantIds,
      ]);
      await m.query(`DELETE FROM payments WHERE "tenantId" = ANY($1)`, [
        this.tenantIds,
      ]);
      await m.query(`DELETE FROM invoices WHERE "tenantId" = ANY($1)`, [
        this.tenantIds,
      ]);
      await m.query(
        `DELETE FROM appointment_services WHERE "tenantId" = ANY($1)`,
        [this.tenantIds],
      );
      await m.query(`DELETE FROM appointments WHERE "tenantId" = ANY($1)`, [
        this.tenantIds,
      ]);
      await m.query(`DELETE FROM services WHERE "tenantId" = ANY($1)`, [
        this.tenantIds,
      ]);
      await m.query(`DELETE FROM customers WHERE id = ANY($1)`, [
        this.customerIds,
      ]);
      await m.query(`DELETE FROM nphies_payers WHERE id = ANY($1)`, [
        this.payerIds,
      ]);
      await m.query(`DELETE FROM audit_logs WHERE "tenantId" = ANY($1)`, [
        this.tenantIds,
      ]);
      await m.query(`DELETE FROM staff_profiles WHERE "tenantId" = ANY($1)`, [
        this.tenantIds,
      ]);
      await m.query(`DELETE FROM users WHERE id = ANY($1)`, [this.userIds]);
      await m.query(`DELETE FROM branches WHERE "tenantId" = ANY($1)`, [
        this.tenantIds,
      ]);
      await m.query(`DELETE FROM tenants WHERE id = ANY($1)`, [this.tenantIds]);
      await m.query(`DELETE FROM nphies_codes WHERE code_system_id = ANY($1)`, [
        [this.codeSystemId, this.icdSystemId],
      ]);
      await m.query(
        `DELETE FROM data_encryption_keys WHERE purpose = 'nphies-evidence'`,
      );
      await m.query(`DELETE FROM nphies_code_systems WHERE id = ANY($1)`, [
        [this.codeSystemId, this.icdSystemId],
      ]);
    });
    await ds.destroy();
    jest.restoreAllMocks();
  }
}
