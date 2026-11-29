/**
 * NPHIES spec 020, task T123 (quickstart Q7, XCVI): a SUBMITTED claim, its lines and its diagnoses are immutable in SQL.
 * The trigger refuses a direct UPDATE or DELETE; only `status`, `outbound_message_id` and `updated_at` stay mutable.
 * Real Postgres, synthetic data only, everything created is removed (through the guard switch, as a clinic removal does).
 */
import { randomUUID } from 'node:crypto';

import { ClaimHarness, ClaimWorld } from '../test-support/claim-harness';
import { ClaimSnapshotService } from './claim-snapshot.service';

describe('NPHIES claim immutability (T123) — real Postgres', () => {
  const H = new ClaimHarness();
  let A: ClaimWorld;
  let submittedId: string;
  let draftId: string;

  beforeAll(async () => {
    await H.start();
    A = await H.mkWorld('imm', 'SYNTH-IDENTITY-5100000001');
    const mk = async () => {
      const appt = await H.appointment(A, 2);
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
      return claim.id;
    };
    submittedId = await mk();
    await H.claims.submit(A.tenant, H.USER, submittedId);
    draftId = await mk();
  });
  afterAll(async () => {
    await H.stop();
  });

  it('a direct UPDATE of a submitted claim item is refused by the trigger', async () => {
    for (const set of [
      'quantity = 9',
      'unit_price = 1',
      'net = 1',
      'tax = 1',
      'factor = 2',
      `patient_invoice_identifier = 'X'`,
      'patient_share_collected = 5',
      'code_id = code_id',
      `appointment_service_id = '${randomUUID()}'`,
    ]) {
      await expect(
        H.ds.query(`UPDATE nphies_claim_items SET ${set} WHERE claim_id = $1`, [
          submittedId,
        ]),
      ).rejects.toThrow(/immutable/);
    }
  });

  it('a direct DELETE of a submitted claim item, diagnosis or claim is refused', async () => {
    await expect(
      H.ds.query(`DELETE FROM nphies_claim_items WHERE claim_id = $1`, [
        submittedId,
      ]),
    ).rejects.toThrow(/immutable/);
    await expect(
      H.ds.query(`DELETE FROM nphies_claim_diagnoses WHERE claim_id = $1`, [
        submittedId,
      ]),
    ).rejects.toThrow(/immutable/);
    await expect(
      H.ds.query(`DELETE FROM nphies_claims WHERE id = $1`, [submittedId]),
    ).rejects.toThrow(/immutable/);
  });

  it('a new item or diagnosis cannot be added to a submitted claim', async () => {
    await expect(
      H.ds.query(
        `INSERT INTO nphies_claim_items ("tenantId", claim_id, sequence, code_id, quantity, unit_price, factor, tax, net, currency,
            patient_invoice_identifier, patient_share_collected, service_date)
         VALUES ($1, $2, 99, $3, 1, 1, 1, 0, 1, 'SAR', 'X', 0, '2027-01-01')`,
        [A.tenant, submittedId, A.codeId],
      ),
    ).rejects.toThrow(/cannot be added|immutable/);
    await expect(
      H.ds.query(
        `INSERT INTO nphies_claim_diagnoses ("tenantId", claim_id, sequence, code_id) VALUES ($1, $2, 99, $3)`,
        [A.tenant, submittedId, A.diagnosisId],
      ),
    ).rejects.toThrow(/cannot be added|immutable/);
  });

  it('the claim snapshot columns are frozen; only status, outbound_message_id and updated_at move', async () => {
    for (const set of [
      `claim_type = 'DENTAL'`,
      'total_net = 1',
      `currency = 'USD'`,
      `episode_identifier = 'EP-X'`,
      `pre_auth_refs = '{X}'`,
      `identifier_value = 'X'`,
      `snapshot_sha256 = repeat('a', 64)`,
      `care_team = '[]'::jsonb`,
      `encounter = '{}'::jsonb`,
    ]) {
      await expect(
        H.ds.query(`UPDATE nphies_claims SET ${set} WHERE id = $1`, [
          submittedId,
        ]),
      ).rejects.toThrow(/immutable/);
    }
    await expect(
      H.ds.query(
        `UPDATE nphies_claims SET status = 'ERROR', updated_at = now() WHERE id = $1`,
        [submittedId],
      ),
    ).resolves.toBeDefined();
    await H.ds.query(
      `UPDATE nphies_claims SET status = 'SUBMITTED', updated_at = now() WHERE id = $1`,
      [submittedId],
    );
  });

  it('the service never changes a submitted snapshot: reading and refreshing leave every frozen column as it was', async () => {
    const snap = async () =>
      (
        await H.ds.query(
          `SELECT claim_type, total_net::text, currency, episode_identifier, pre_auth_refs, identifier_value, snapshot_sha256,
                  care_team, encounter FROM nphies_claims WHERE id = $1`,
          [submittedId],
        )
      )[0];
    const before = await snap();
    await H.claims.get(A.tenant, submittedId);
    await H.claims.refresh(A.tenant, submittedId);
    expect(await snap()).toEqual(before);
  });

  it('a DRAFT is still editable (the freeze happens at submit) and the net CHECK holds', async () => {
    await expect(
      H.ds.query(
        `UPDATE nphies_claim_items SET quantity = 2, net = 200 WHERE claim_id = $1 AND sequence = 1`,
        [draftId],
      ),
    ).resolves.toBeDefined();
    await expect(
      H.ds.query(
        `UPDATE nphies_claim_items SET net = 5 WHERE claim_id = $1 AND sequence = 1`,
        [draftId],
      ),
    ).rejects.toThrow(/CHK_nphies_claim_items_net/);
  });

  it('the snapshot hash stored at submit equals the hash of what is stored', async () => {
    const [row] = await H.ds.query(
      `SELECT snapshot_sha256 FROM nphies_claims WHERE id = $1`,
      [submittedId],
    );
    const recomputed = await new ClaimSnapshotService(H.ds).hashOf(
      H.ds.manager,
      A.tenant,
      submittedId,
    );
    expect(recomputed).toBe(row.snapshot_sha256);
  });
});
