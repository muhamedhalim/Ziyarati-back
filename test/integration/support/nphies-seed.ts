/**
 * Seed values for the NPHIES tables (spec 020), shared by the row-by-row integration proofs (tenant
 * offboarding, and any later whole-clinic proof). The generic `PgFactory` placeholders cannot satisfy
 * the NPHIES CHECK constraints and its single-column foreign-key model does not know the
 * tenant-matched composite keys, so ONE valid chain is inserted per clinic with plain SQL, parents
 * first. All values are synthetic.
 */
import { randomUUID } from 'node:crypto';
import type { DataSource } from 'typeorm';

import type { World } from './pg-factory';

/** The tenant-owned NPHIES tables this seeder fills (one row each per clinic). */
export const NPHIES_SEEDED_TABLES: ReadonlySet<string> = new Set([
  'insurance_coverages',
  'nphies_adjudication_items',
  'nphies_adjudications',
  'nphies_authorization_item_links',
  'nphies_authorization_items',
  'nphies_authorizations',
  'nphies_claim_diagnoses',
  'nphies_claim_items',
  'nphies_claims',
  'nphies_code_mappings',
  'nphies_communications',
  'nphies_eligibility_checks',
  'nphies_evidence_reencryptions',
  'nphies_exchange_evidence',
  'nphies_message_events',
  'nphies_messages',
  'nphies_payment_notices',
  'nphies_payment_reconciliations',
  'nphies_poll_runs',
  'nphies_practitioner_identities',
  'nphies_provider_credentials',
  'nphies_provider_profiles',
  'nphies_quarantine',
  'nphies_reconciliation_allocations',
  'nphies_supporting_info',
  'nphies_tenant_payers',
]);

const SHA = 'f'.repeat(64);
const SYS = 'https://example.invalid/synthetic';

export interface NphiesGlobals {
  payerId: string;
  codeId: string;
}

/** The platform reference rows (shared, never deleted with a clinic). Created once per run. */
export async function seedNphiesGlobals(
  ds: DataSource,
): Promise<NphiesGlobals> {
  const run = randomUUID().slice(0, 8);
  const [payer] = await ds.query(
    `INSERT INTO nphies_payers (environment, licence_system, licence_value, name_en, kind)
     VALUES ('simulated', $1, $2, 'Synthetic payer', 'HIC') RETURNING id`,
    [SYS, `SEED-PAYER-${run}`],
  );
  const [system] = await ds.query(
    `INSERT INTO nphies_code_systems (uri, version) VALUES ($1, '1') RETURNING id`,
    [`${SYS}/codes-${run}`],
  );
  const [code] = await ds.query(
    `INSERT INTO nphies_codes (code_system_id, code) VALUES ($1, 'SYN-1') RETURNING id`,
    [system.id],
  );
  return { payerId: payer.id, codeId: code.id };
}

/** One valid chain of NPHIES rows for the clinic of `w`: every tenant-owned NPHIES table gets one row. */
export async function seedNphiesChain(
  w: World,
  ds: DataSource,
  g: NphiesGlobals,
): Promise<void> {
  const tenantId = w.get('tenants');
  if (!tenantId) throw new Error('seedNphiesChain: the world has no tenant');
  const branchId = w.get('branches') ?? (await w.make('branches'));
  const customerId = w.get('customers') ?? (await w.make('customers'));
  const id = async (sql: string, params: unknown[]): Promise<string> =>
    (await ds.query(sql, params))[0].id as string;
  const unique = () => randomUUID().slice(0, 12);

  const profile = await id(
    `INSERT INTO nphies_provider_profiles ("tenantId", environment, licence_system, licence_value, display_name)
     VALUES ($1, 'simulated', $2, $3, 'Synthetic clinic') RETURNING id`,
    [tenantId, SYS, `SEED-LIC-${unique()}`],
  );
  await ds.query(
    `INSERT INTO nphies_provider_credentials ("tenantId", provider_profile_id, environment, state, private_key_enc, certificate_chain_enc)
     VALUES ($1, $2, 'simulated', 'ACTIVE', 'enc:v1:synthetic', 'enc:v1:synthetic')`,
    [tenantId, profile],
  );
  await ds.query(
    `INSERT INTO nphies_tenant_payers ("tenantId", provider_profile_id, payer_id) VALUES ($1, $2, $3)`,
    [tenantId, profile, g.payerId],
  );
  await ds.query(
    `INSERT INTO nphies_practitioner_identities ("tenantId", staff_profile_id) VALUES ($1, $2)`,
    [tenantId, randomUUID()],
  );
  await ds.query(
    `INSERT INTO nphies_code_mappings ("tenantId", service_id, code_id, claim_type)
     VALUES ($1, $2, $3, 'PROFESSIONAL')`,
    [tenantId, randomUUID(), g.codeId],
  );
  const coverage = await id(
    `INSERT INTO insurance_coverages ("tenantId", customer_id, payer_id, member_id_enc)
     VALUES ($1, $2, $3, 'synthetic') RETURNING id`,
    [tenantId, customerId, g.payerId],
  );

  const message = (direction: string) =>
    id(
      `INSERT INTO nphies_messages ("tenantId", provider_profile_id, environment, direction, event_code,
          bundle_id, message_header_id, request_sha256, state)
       VALUES ($1, $2, 'simulated', $3, 'synthetic', $4, $5, $6, 'DELIVERED') RETURNING id`,
      [tenantId, profile, direction, randomUUID(), randomUUID(), SHA],
    );
  const outbound = await message('OUTBOUND');
  const inbound = await message('INBOUND');
  const evidence = await id(
    `INSERT INTO nphies_exchange_evidence ("tenantId", message_id, kind, body_enc, byte_length, sha256)
     VALUES ($1, $2, 'POLLED', 'enc:v1:synthetic', 10, $3) RETURNING id`,
    [tenantId, inbound, SHA],
  );
  await ds.query(
    `INSERT INTO nphies_evidence_reencryptions ("tenantId", evidence_id, body_enc, sha256) VALUES ($1, $2, 'enc:ev1:synthetic', $3)`,
    [tenantId, evidence, SHA],
  );
  await ds.query(
    `INSERT INTO nphies_message_events ("tenantId", message_id, to_state, actor) VALUES ($1, $2, 'DELIVERED', 'worker')`,
    [tenantId, outbound],
  );
  await ds.query(
    `INSERT INTO nphies_poll_runs ("tenantId", provider_profile_id, trigger_kind) VALUES ($1, $2, 'MANUAL')`,
    [tenantId, profile],
  );
  await ds.query(
    `INSERT INTO nphies_quarantine ("tenantId", provider_profile_id, inbound_evidence_id, reason)
     VALUES ($1, $2, $3, 'NO_MATCH')`,
    [tenantId, profile, evidence],
  );
  await ds.query(
    `INSERT INTO nphies_eligibility_checks ("tenantId", provider_profile_id, customer_id, payer_id, environment, purpose, service_date)
     VALUES ($1, $2, $3, $4, 'simulated', 'benefits', '2026-11-28')`,
    [tenantId, profile, customerId, g.payerId],
  );

  const authorization = await id(
    `INSERT INTO nphies_authorizations ("tenantId", provider_profile_id, customer_id, coverage_id, payer_id,
        environment, claim_type, identifier_system, identifier_value)
     VALUES ($1, $2, $3, $4, $5, 'simulated', 'PROFESSIONAL', $6, $7) RETURNING id`,
    [
      tenantId,
      profile,
      customerId,
      coverage,
      g.payerId,
      SYS,
      `SEED-PA-${unique()}`,
    ],
  );
  const authorizationItem = await id(
    `INSERT INTO nphies_authorization_items ("tenantId", authorization_id, sequence, code_id, quantity, unit_price, net, currency)
     VALUES ($1, $2, 1, $3, 1, 10, 10, 'SAR') RETURNING id`,
    [tenantId, authorization, g.codeId],
  );
  // The appointment side of a link has no foreign key (history survives), so a synthetic id is a valid seed.
  await ds.query(
    `INSERT INTO nphies_authorization_item_links ("tenantId", authorization_item_id, appointment_service_id, appointment_id)
     VALUES ($1, $2, $3, $4)`,
    [tenantId, authorizationItem, randomUUID(), randomUUID()],
  );
  const claim = await id(
    `INSERT INTO nphies_claims ("tenantId", "branchId", provider_profile_id, customer_id, coverage_id, payer_id,
        environment, claim_type, identifier_system, identifier_value, episode_identifier, total_net, currency)
     VALUES ($1, $2, $3, $4, $5, $6, 'simulated', 'PROFESSIONAL', $7, $8, 'EP-1', 10, 'SAR') RETURNING id`,
    [
      tenantId,
      branchId,
      profile,
      customerId,
      coverage,
      g.payerId,
      SYS,
      `SEED-CLM-${unique()}`,
    ],
  );
  await ds.query(
    `INSERT INTO nphies_claim_items ("tenantId", claim_id, sequence, code_id, quantity, unit_price, net, currency,
        patient_invoice_identifier, service_date)
     VALUES ($1, $2, 1, $3, 1, 10, 10, 'SAR', 'INV-1', '2026-11-28')`,
    [tenantId, claim, g.codeId],
  );
  await ds.query(
    `INSERT INTO nphies_claim_diagnoses ("tenantId", claim_id, sequence, code_id) VALUES ($1, $2, 1, $3)`,
    [tenantId, claim, g.codeId],
  );
  await ds.query(
    `INSERT INTO nphies_supporting_info ("tenantId", claim_id, sequence, category_code) VALUES ($1, $2, 1, 'synthetic')`,
    [tenantId, claim],
  );
  // The claim is submitted only after its snapshot is complete, as in real use; from here it is frozen.
  await ds.query(
    `UPDATE nphies_claims SET status = 'SUBMITTED' WHERE id = $1`,
    [claim],
  );
  const adjudication = await id(
    `INSERT INTO nphies_adjudications ("tenantId", subject_type, subject_id, inbound_message_id, processing_outcome)
     VALUES ($1, 'CLAIM', $2, $3, 'partial') RETURNING id`,
    [tenantId, claim, inbound],
  );
  await ds.query(
    `INSERT INTO nphies_adjudication_items ("tenantId", adjudication_id, item_sequence, category, amount)
     VALUES ($1, $2, 1, 'benefit', 10)`,
    [tenantId, adjudication],
  );
  await ds.query(
    `INSERT INTO nphies_communications ("tenantId", direction, about_type, about_id, payer_id)
     VALUES ($1, 'INBOUND_REQUEST', 'CLAIM', $2, $3)`,
    [tenantId, claim, g.payerId],
  );
  const reconciliationMessage = await message('INBOUND');
  const reconciliation = await id(
    `INSERT INTO nphies_payment_reconciliations ("tenantId", provider_profile_id, payer_id, inbound_message_id, environment, payment_amount, currency)
     VALUES ($1, $2, $3, $4, 'simulated', 10, 'SAR') RETURNING id`,
    [tenantId, profile, g.payerId, reconciliationMessage],
  );
  await ds.query(
    `INSERT INTO nphies_reconciliation_allocations ("tenantId", reconciliation_id, claim_id, amount, currency)
     VALUES ($1, $2, $3, 10, 'SAR')`,
    [tenantId, reconciliation, claim],
  );
  await ds.query(
    `INSERT INTO nphies_payment_notices ("tenantId", reconciliation_id, amount, currency) VALUES ($1, $2, 10, 'SAR')`,
    [tenantId, reconciliation],
  );
}
