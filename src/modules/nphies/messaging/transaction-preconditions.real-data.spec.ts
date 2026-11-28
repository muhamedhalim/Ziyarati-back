/**
 * NPHIES spec 020, task T080 — server-side transaction preconditions against REAL Postgres (Q46).
 * Every refused path is a 409 with a stable reason and creates NO message. Synthetic data only.
 */
import { randomUUID } from 'node:crypto';

import type { DataSource } from 'typeorm';

import { SeedDataSource } from '../../../seed/data-source';
import {
  deleteTenantRows,
  removeSyntheticNphiesRows,
} from '../test-support/nphies-test-cleanup';
import { NphiesTransactionPreconditions } from './transaction-preconditions';

const SYS = 'https://example.invalid/sys';
const SHA = 'e'.repeat(64);

describe('NphiesTransactionPreconditions — real Postgres (T080)', () => {
  let ds: DataSource;
  let pre: NphiesTransactionPreconditions;
  const suffix = randomUUID().slice(0, 8);
  const tenantIds: string[] = [];
  let tenantA = '';
  let tenantB = '';
  let profile = '';
  let customer = '';
  let coverage = '';
  let payerId = '';
  let branch = '';
  const systemIds = { systems: [] as string[] };

  const id = async (sql: string, p: unknown[]) =>
    (await ds.query(sql, p))[0].id as string;
  const mkTenant = async (tag: string) => {
    const slug = `nphies-pre-${tag}-${suffix}`;
    const t = await id(
      `INSERT INTO tenants (name, slug, contact_email, approval_status, is_active, created_at)
       VALUES ($1, $2, $3, 'APPROVED', true, now() at time zone 'utc') RETURNING id`,
      [`NPHIES pre ${tag}`, slug, `${slug}@example.test`],
    );
    tenantIds.push(t);
    return t;
  };

  const message = (state: string) =>
    id(
      `INSERT INTO nphies_messages ("tenantId", provider_profile_id, environment, direction, event_code, bundle_id, message_header_id, request_sha256, state)
       VALUES ($1, $2, 'simulated', 'OUTBOUND', 'claim-request', $3, $4, $5, $6) RETURNING id`,
      [tenantA, profile, randomUUID(), randomUUID(), SHA, state],
    );
  const claim = (
    status: string,
    appointmentId: string | null,
    messageId: string | null = null,
    type = 'PROFESSIONAL',
  ) =>
    id(
      `INSERT INTO nphies_claims ("tenantId", "branchId", provider_profile_id, customer_id, coverage_id, payer_id, appointment_id, environment, claim_type,
          identifier_system, identifier_value, episode_identifier, total_net, currency, status, outbound_message_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7,'simulated',$8,$9,$10,'EP-1',10,'SAR',$11,$12) RETURNING id`,
      [
        tenantA,
        branch,
        profile,
        customer,
        coverage,
        payerId,
        appointmentId,
        type,
        SYS,
        `PRE-${randomUUID().slice(0, 10)}`,
        status,
        messageId,
      ],
    );
  const auth = (
    status: string,
    root: string | null = null,
    messageId: string | null = null,
  ) =>
    id(
      `INSERT INTO nphies_authorizations ("tenantId", provider_profile_id, customer_id, coverage_id, payer_id, environment, claim_type,
          identifier_system, identifier_value, status, root_authorization_id, outbound_message_id)
       VALUES ($1,$2,$3,$4,$5,'simulated','PROFESSIONAL',$6,$7,$8,$9,$10) RETURNING id`,
      [
        tenantA,
        profile,
        customer,
        coverage,
        payerId,
        SYS,
        `PRE-PA-${randomUUID().slice(0, 10)}`,
        status,
        root,
        messageId,
      ],
    );
  const adjudication = async (claimId: string, outcome: string) => {
    const inbound = await id(
      `INSERT INTO nphies_messages ("tenantId", provider_profile_id, environment, direction, event_code, bundle_id, message_header_id, request_sha256, state)
       VALUES ($1,$2,'simulated','INBOUND','claim-response',$3,$4,$5,'DELIVERED') RETURNING id`,
      [tenantA, profile, randomUUID(), randomUUID(), SHA],
    );
    await ds.query(
      `INSERT INTO nphies_adjudications ("tenantId", subject_type, subject_id, inbound_message_id, processing_outcome) VALUES ($1,'CLAIM',$2,$3,$4)`,
      [tenantA, claimId, inbound, outcome],
    );
  };
  const messageCount = async () =>
    (
      await ds.query(
        `SELECT count(*)::int AS n FROM nphies_messages WHERE "tenantId" = ANY($1)`,
        [tenantIds],
      )
    )[0].n as number;

  const expect409 = async (p: Promise<unknown>) => {
    const before = await messageCount();
    await expect(p).rejects.toMatchObject({
      publicContext: { reason: 'NPHIES_SUBJECT_NOT_SETTLED' },
      statusCode: 409,
    });
    expect(await messageCount()).toBe(before);
  };

  beforeAll(async () => {
    ds = await SeedDataSource.initialize();
    pre = new NphiesTransactionPreconditions(ds);
    tenantA = await mkTenant('a');
    tenantB = await mkTenant('b');
    branch = await id(
      `INSERT INTO branches (name, "tenantId") VALUES ('B', $1) RETURNING id`,
      [tenantA],
    );
    customer = await id(
      `INSERT INTO customers (phone, "tenantId") VALUES ($1, $2) RETURNING id`,
      [`+9665${Math.floor(Math.random() * 1e8)}`, tenantA],
    );
    profile = await id(
      `INSERT INTO nphies_provider_profiles ("tenantId", environment, licence_system, licence_value, display_name) VALUES ($1,'simulated',$2,$3,'S') RETURNING id`,
      [tenantA, SYS, `PRE-LIC-${suffix}`],
    );
    payerId = await id(
      `INSERT INTO nphies_payers (environment, licence_system, licence_value, name_en, kind) VALUES ('simulated',$1,$2,'Synthetic payer','HIC') RETURNING id`,
      [SYS, `PRE-PAYER-${suffix}`],
    );
    coverage = await id(
      `INSERT INTO insurance_coverages ("tenantId", customer_id, payer_id, member_id_enc) VALUES ($1,$2,$3,'synthetic') RETURNING id`,
      [tenantA, customer, payerId],
    );
    systemIds.systems.push(payerId);
  });

  afterAll(async () => {
    await removeSyntheticNphiesRows(ds, async (m) => {
      await deleteTenantRows(
        m,
        [
          'nphies_adjudication_items',
          'nphies_adjudications',
          'nphies_claims',
          'nphies_authorizations',
          'nphies_message_events',
          'nphies_exchange_evidence',
          'nphies_messages',
          'insurance_coverages',
          'nphies_provider_profiles',
          'customers',
          'branches',
        ],
        tenantIds,
      );
      await m.query(`DELETE FROM nphies_payers WHERE id = ANY($1)`, [
        systemIds.systems,
      ]);
      await m.query(`DELETE FROM tenants WHERE id = ANY($1)`, [tenantIds]);
    });
    await ds.destroy();
  });

  it('a new claim for an appointment with no earlier claim is allowed', async () => {
    await expect(
      pre.assertAllowed(tenantA, 'NEW_CLAIM', {
        environment: 'simulated',
        appointmentId: randomUUID(),
        claimType: 'PROFESSIONAL',
      }),
    ).resolves.toBeUndefined();
  });

  it.each(['READY', 'SUBMITTED', 'OUTCOME_UNKNOWN', 'STALLED'])(
    'a new claim for the same appointment and type is refused while the claim is %s',
    async (status) => {
      const appointment = randomUUID();
      await claim(status, appointment);
      await expect409(
        pre.assertAllowed(tenantA, 'NEW_CLAIM', {
          environment: 'simulated',
          appointmentId: appointment,
          claimType: 'PROFESSIONAL',
        }),
      );
    },
  );

  it.each(['READY', 'SENDING', 'OUTCOME_UNKNOWN', 'STALLED'])(
    'is refused while the claim message is %s, even if the claim itself looks settled',
    async (state) => {
      const appointment = randomUUID();
      await claim('ADJUDICATED', appointment, await message(state));
      await expect409(
        pre.assertAllowed(tenantA, 'NEW_CLAIM', {
          environment: 'simulated',
          appointmentId: appointment,
          claimType: 'PROFESSIONAL',
        }),
      );
    },
  );

  it('another claim type for the same appointment is independent', async () => {
    const appointment = randomUUID();
    await claim('SUBMITTED', appointment, null, 'PROFESSIONAL');
    await expect(
      pre.assertAllowed(tenantA, 'NEW_CLAIM', {
        environment: 'simulated',
        appointmentId: appointment,
        claimType: 'DENTAL',
      }),
    ).resolves.toBeUndefined();
  });

  it('a settled subject (ADJUDICATED with a DELIVERED message) does not block a new transaction', async () => {
    const appointment = randomUUID();
    await claim('ADJUDICATED', appointment, await message('DELIVERED'));
    await expect(
      pre.assertAllowed(tenantA, 'NEW_CLAIM', {
        environment: 'simulated',
        appointmentId: appointment,
        claimType: 'PROFESSIONAL',
      }),
    ).resolves.toBeUndefined();
  });

  it('a follow-up needs an ADJUDICATED claim whose processing outcome is complete', async () => {
    const partial = await claim(
      'ADJUDICATED',
      randomUUID(),
      await message('DELIVERED'),
    );
    await adjudication(partial, 'partial');
    await expect409(
      pre.assertAllowed(tenantA, 'FOLLOW_UP_CLAIM', {
        environment: 'simulated',
        claimId: partial,
      }),
    );

    const complete = await claim(
      'ADJUDICATED',
      randomUUID(),
      await message('DELIVERED'),
    );
    await adjudication(complete, 'complete');
    await expect(
      pre.assertAllowed(tenantA, 'FOLLOW_UP_CLAIM', {
        environment: 'simulated',
        claimId: complete,
      }),
    ).resolves.toBeUndefined();

    const pending = await claim(
      'PENDING_AT_PAYER',
      randomUUID(),
      await message('DELIVERED'),
    );
    await expect409(
      pre.assertAllowed(tenantA, 'FOLLOW_UP_CLAIM', {
        environment: 'simulated',
        claimId: pending,
      }),
    );
    await expect409(
      pre.assertAllowed(tenantA, 'FOLLOW_UP_CLAIM', {
        environment: 'simulated',
      }),
    );
  });

  it("another tenant's claim is invisible: a follow-up on it is refused", async () => {
    const complete = await claim(
      'ADJUDICATED',
      randomUUID(),
      await message('DELIVERED'),
    );
    await adjudication(complete, 'complete');
    await expect409(
      pre.assertAllowed(tenantB, 'FOLLOW_UP_CLAIM', {
        environment: 'simulated',
        claimId: complete,
      }),
    );
    await expect409(
      pre.assertAllowed(tenantB, 'FOLLOW_UP_CLAIM', {
        environment: 'simulated',
        claimId: 'not-a-uuid',
      }),
    );
  });

  it('a restatement needs an ADJUDICATED authorization, and no unsettled message anywhere in its chain', async () => {
    const draft = await auth('DRAFT');
    await expect409(
      pre.assertAllowed(tenantA, 'RESTATEMENT', {
        environment: 'simulated',
        authorizationId: draft,
      }),
    );
    const ok = await auth('ADJUDICATED', null, await message('DELIVERED'));
    await expect(
      pre.assertAllowed(tenantA, 'RESTATEMENT', {
        environment: 'simulated',
        authorizationId: ok,
      }),
    ).resolves.toBeUndefined();

    const root = await auth('ADJUDICATED', null, await message('DELIVERED'));
    await auth('SUBMITTED', root, await message('SENDING'));
    await expect409(
      pre.assertAllowed(tenantA, 'RESTATEMENT', {
        environment: 'simulated',
        authorizationId: root,
      }),
    );
  });

  it('a correction after ERROR is refused outside simulated until T136', async () => {
    await expect409(
      pre.assertAllowed(tenantA, 'CORRECTION', { environment: 'oba' }),
    );
    await expect409(
      pre.assertAllowed(tenantA, 'CORRECTION', { environment: 'production' }),
    );
    await expect(
      pre.assertAllowed(tenantA, 'CORRECTION', { environment: 'simulated' }),
    ).resolves.toBeUndefined();
  });

  it('a cancellation needs a processed or pending subject that is settled', async () => {
    const ok = await claim(
      'ADJUDICATED',
      randomUUID(),
      await message('DELIVERED'),
    );
    await expect(
      pre.assertAllowed(tenantA, 'CANCEL', {
        environment: 'simulated',
        claimId: ok,
      }),
    ).resolves.toBeUndefined();
    const unknown = await claim(
      'OUTCOME_UNKNOWN',
      randomUUID(),
      await message('OUTCOME_UNKNOWN'),
    );
    await expect409(
      pre.assertAllowed(tenantA, 'CANCEL', {
        environment: 'simulated',
        claimId: unknown,
      }),
    );
    const draft = await claim('DRAFT', randomUUID());
    await expect409(
      pre.assertAllowed(tenantA, 'CANCEL', {
        environment: 'simulated',
        claimId: draft,
      }),
    );
    await expect409(
      pre.assertAllowed(tenantA, 'CANCEL', { environment: 'simulated' }),
    );
  });

  it('a status check and a focused poll stay allowed in every unknown state', async () => {
    const appointment = randomUUID();
    const c = await claim(
      'OUTCOME_UNKNOWN',
      appointment,
      await message('STALLED'),
    );
    for (const op of ['STATUS_CHECK', 'FOCUSED_POLL'] as const) {
      await expect(
        pre.assertAllowed(tenantA, op, {
          environment: 'simulated',
          claimId: c,
          appointmentId: appointment,
          claimType: 'PROFESSIONAL',
        }),
      ).resolves.toBeUndefined();
    }
  });
});
