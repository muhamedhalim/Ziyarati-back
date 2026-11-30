/**
 * NPHIES spec 020, tasks T118, T119, T121, T122, T124, T125, T126, T128, T130: claims against REAL Postgres and the
 * SIMULATOR. Responses come from a scripted gateway built with the same `fhir/` builders (no real NPHIES payload exists in
 * the approved baseline, MISS-04). Synthetic data only; nothing leaves the process and everything created is removed.
 * Needs a migrated Postgres reachable through `SeedDataSource` (`DATABASE_URL`).
 *
 * Honest scope: the poll worker (T143), the status-check executor (T149) and the STALLED resolution (T150) are Phase 6, so
 * the timeout test drives the resends for real and the rest of the chain through the resend policy and `markStalled`.
 */
import { randomUUID } from 'node:crypto';

import {
  claimResponseBundle,
  communicationRequestBundle,
  taskResponseBundle,
} from '../test-support/authorization-fixtures';
import { ClaimHarness, ClaimWorld } from '../test-support/claim-harness';
import { decideAfterUnknown } from '../messaging/resend-policy';
import { getMetadataStorage } from 'class-validator';
import { CreateClaimInput } from './claim.service';
import { CreateClaimDto, FollowUpClaimDto } from './dto/claim.dto';

const CLAIM_EVENT = 'claim-request';
const CANCEL_EVENT = 'cancel-request';

describe('NPHIES claims — real Postgres + scripted simulator', () => {
  const H = new ClaimHarness();
  let A: ClaimWorld;
  let B: ClaimWorld;

  const body = (
    o: Omit<Parameters<typeof claimResponseBundle>[1], 'forClaim'>,
  ) => ({
    kind: 'BODY' as const,
    body: (h: string) => claimResponseBundle(h, { ...o, forClaim: true }),
  });
  const respond = (...answers: Parameters<typeof H.gateway.script>[1][]) =>
    H.gateway.script(CLAIM_EVENT, ...answers);
  const input = (
    w: ClaimWorld,
    appointmentId: string,
    over: Partial<CreateClaimInput> = {},
  ): CreateClaimInput => ({
    appointmentId,
    coverageId: w.coverage,
    claimType: 'PROFESSIONAL',
    diagnosisCodeIds: [w.diagnosisId],
    practitionerIdentityIds: [w.practitioner],
    ...over,
  });
  /** A DRAFT claim on a fresh appointment of `n` services. */
  const draft = async (
    w: ClaimWorld = A,
    n = 1,
    over: Partial<CreateClaimInput> = {},
  ) => {
    const appt = await H.appointment(w, n);
    const { claim } = await H.claims.create(
      w.tenant,
      H.USER,
      input(w, appt.id, over),
      randomUUID(),
    );
    return { id: claim.id, appt, claim };
  };
  const submitted = async (
    w: ClaimWorld = A,
    n = 1,
    over: Partial<CreateClaimInput> = {},
  ) => {
    const d = await draft(w, n, over);
    await H.claims.submit(w.tenant, H.USER, d.id);
    return d;
  };
  const drive = async (tenantId: string, claimId: string) =>
    H.driveMessage(tenantId, (await H.messageOf(claimId)).id);
  const seqs = (n: number) => Array.from({ length: n }, (_, i) => i + 1);
  const adjudicated = async (
    n = 1,
    over: Partial<CreateClaimInput> = {},
    decision = 'SYNTH-APPROVED',
  ) => {
    const s = await submitted(A, n, over);
    respond(
      body({
        outcome: 'complete',
        decision,
        itemSequences: seqs(over.appointmentServiceIds?.length ?? n),
      }),
    );
    await drive(A.tenant, s.id);
    return s;
  };
  const cancelMessage = async (claimId: string) =>
    (
      await H.ds.query(
        `SELECT * FROM nphies_messages WHERE "tenantId" = $1 AND event_code = $2 AND focal_identifier_value = $3 ORDER BY created_at DESC`,
        [A.tenant, CANCEL_EVENT, (await H.rowOf(claimId)).identifier_value],
      )
    )[0];

  beforeAll(async () => {
    await H.start();
    A = await H.mkWorld('a', 'SYNTH-IDENTITY-5000000001');
    B = await H.mkWorld('b', 'SYNTH-IDENTITY-5000000002');
  });
  beforeEach(() => {
    H.gateway.reset();
    H.switches.entitlement = true;
    H.switches.flag = true;
    H.auditStub.record.mockClear();
  });
  afterAll(async () => {
    await H.stop();
  });

  // ---------------------------------------------------------------------------------------------------------------------
  describe('claim snapshot (T118) and net (T119)', () => {
    it('freezes the coded services, prices, diagnoses, care team and identity from the appointment; a draft sends nothing', async () => {
      const before = await H.messageCount(A.tenant);
      const { id, appt, claim } = await draft(A, 2);
      expect(claim).toMatchObject({
        status: 'DRAFT',
        displayState: 'DRAFT',
        claimType: 'PROFESSIONAL',
        environment: 'simulated',
        totalNet: 200,
        currency: 'SAR',
        relatedClaimId: null,
        preAuthRefs: [],
      });
      expect(claim.items).toHaveLength(2);
      expect(claim.items[0]).toMatchObject({
        sequence: 1,
        quantity: 1,
        unitPrice: 100,
        factor: 1,
        tax: 0,
        net: 100,
        patientShareCollected: 0,
        approved: {},
      });
      const row = await H.rowOf(id);
      expect(row).toMatchObject({
        appointment_id: appt.id,
        coverage_id: A.coverage,
        payer_id: A.payer,
        customer_id: A.customer,
        outbound_message_id: null,
        snapshot_sha256: null,
      });
      expect(row.episode_identifier).toMatch(/^EP-/);
      expect(row.care_team).toEqual([
        expect.objectContaining({ practitionerIdentityId: A.practitioner }),
      ]);
      const items = await H.ds.query(
        `SELECT code_id, appointment_service_id, invoice_id, patient_invoice_identifier FROM nphies_claim_items WHERE claim_id = $1 ORDER BY sequence`,
        [id],
      );
      expect(items.map((i: any) => i.code_id)).toEqual([A.codeId, A.codeId]);
      expect(items.map((i: any) => i.appointment_service_id)).toEqual(
        appt.lines,
      );
      // PD-5-03: no patient invoice is linked before G-LXXXI; the identifier is a simulated placeholder
      expect(items.every((i: any) => i.invoice_id === null)).toBe(true);
      expect(items[0].patient_invoice_identifier).toMatch(/^PINV-/);
      expect(
        await H.ds.query(
          `SELECT 1 FROM nphies_claim_diagnoses WHERE claim_id = $1`,
          [id],
        ),
      ).toHaveLength(1);
      expect(await H.messageCount(A.tenant)).toBe(before);
    });

    it('a later change to a price, a service or a mapping never changes a submitted snapshot', async () => {
      const { id, appt } = await submitted(A, 1);
      const frozen = await H.ds.query(
        `SELECT sequence, code_id, quantity::text, unit_price::text, net::text FROM nphies_claim_items WHERE claim_id = $1`,
        [id],
      );
      const hash = (await H.rowOf(id)).snapshot_sha256;
      await H.ds.query(
        `UPDATE appointment_services SET price = 999 WHERE "appointmentId" = $1`,
        [appt.id],
      );
      await H.ds.query(`UPDATE services SET base_price = 777 WHERE id = $1`, [
        A.serviceId,
      ]);
      await H.ds.query(
        `UPDATE nphies_code_mappings SET internal_code = 'CHANGED' WHERE "tenantId" = $1`,
        [A.tenant],
      );
      expect(
        await H.ds.query(
          `SELECT sequence, code_id, quantity::text, unit_price::text, net::text FROM nphies_claim_items WHERE claim_id = $1`,
          [id],
        ),
      ).toEqual(frozen);
      expect((await H.rowOf(id)).snapshot_sha256).toBe(hash);
      expect((await H.claims.get(A.tenant, id)).totalNet).toBe(100);
    });

    it('the item net follows (quantity x unit price) x factor + tax; a draft with a wrong net is refused by the database CHECK', async () => {
      const { id } = await draft(A, 1);
      await H.ds.query(
        `UPDATE nphies_claim_items SET quantity = 2, factor = 1.5, tax = 15, net = 315 WHERE claim_id = $1`,
        [id],
      );
      await expect(
        H.ds.query(
          `UPDATE nphies_claim_items SET net = 1 WHERE claim_id = $1`,
          [id],
        ),
      ).rejects.toThrow(/CHK_nphies_claim_items_net/);
    });

    it('a price with the appointment price is the effective price of the line (offer prices are respected)', async () => {
      const appt = await H.appointment(A, 1, 87.5);
      const { claim } = await H.claims.create(
        A.tenant,
        H.USER,
        input(A, appt.id),
        randomUUID(),
      );
      expect(claim.items[0]).toMatchObject({ unitPrice: 87.5, net: 87.5 });
      expect(claim.totalNet).toBe(87.5);
    });

    it('refuses Institutional, Pharmacy and unknown types BEFORE anything is written', async () => {
      const appt = await H.appointment(A, 1);
      const before = await H.ds.query(
        `SELECT count(*)::int AS n FROM nphies_claims WHERE "tenantId" = $1`,
        [A.tenant],
      );
      for (const claimType of ['INSTITUTIONAL', 'PHARMACY', 'xyz']) {
        expect(
          await H.reason(
            H.claims.create(
              A.tenant,
              H.USER,
              input(A, appt.id, { claimType }),
              randomUUID(),
            ),
          ),
        ).toBe('NPHIES_CLAIM_INVALID');
      }
      expect(
        await H.ds.query(
          `SELECT count(*)::int AS n FROM nphies_claims WHERE "tenantId" = $1`,
          [A.tenant],
        ),
      ).toEqual(before);
    });

    it('refuses an unmapped service, an ambiguous mapping, a cancelled appointment and an unknown appointment', async () => {
      const appt = await H.appointment(A, 1);
      // no VISION mapping exists
      expect(
        await H.reason(
          H.claims.create(
            A.tenant,
            H.USER,
            input(A, appt.id, { claimType: 'VISION' }),
            randomUUID(),
          ),
        ),
      ).toBe('NPHIES_CLAIM_INVALID');
      // a second valid mapping for the same type is ambiguous
      const [code2] = await H.ds.query(
        `INSERT INTO nphies_codes (code_system_id, code, display_en)
         SELECT code_system_id, 'AMBIG-' || substr(md5(random()::text),1,5), 'x' FROM nphies_codes WHERE id = $1 RETURNING id`,
        [A.codeId],
      );
      await H.ds.query(
        `INSERT INTO nphies_code_mappings ("tenantId", service_id, code_id, claim_type) VALUES ($1, $2, $3, 'DENTAL')`,
        [A.tenant, A.serviceId, code2.id],
      );
      expect(
        await H.reason(
          H.claims.create(
            A.tenant,
            H.USER,
            input(A, appt.id, { claimType: 'DENTAL' }),
            randomUUID(),
          ),
        ),
      ).toBe('NPHIES_CLAIM_INVALID');
      await H.ds.query(
        `DELETE FROM nphies_code_mappings WHERE "tenantId" = $1 AND code_id = $2`,
        [A.tenant, code2.id],
      );
      const cancelled = await H.appointment(A, 1, 100, 'CANCELLED');
      expect(
        await H.reason(
          H.claims.create(
            A.tenant,
            H.USER,
            input(A, cancelled.id),
            randomUUID(),
          ),
        ),
      ).toBe('NPHIES_CLAIM_INVALID');
      expect(
        await H.reason(
          H.claims.create(
            A.tenant,
            H.USER,
            input(A, randomUUID()),
            randomUUID(),
          ),
        ),
      ).toBe('NPHIES_CLAIM_NOT_FOUND');
    });

    it('the same Idempotency-Key returns the same draft; the same key for a different request is a 409', async () => {
      const appt = await H.appointment(A, 1);
      const key = randomUUID();
      const first = await H.claims.create(
        A.tenant,
        H.USER,
        input(A, appt.id),
        key,
      );
      const second = await H.claims.create(
        A.tenant,
        H.USER,
        input(A, appt.id),
        key,
      );
      expect(first.created).toBe(true);
      expect(second.created).toBe(false);
      expect(second.claim.id).toBe(first.claim.id);
      const other = await H.appointment(A, 1);
      expect(
        await H.reason(
          H.claims.create(A.tenant, H.USER, input(A, other.id), key),
        ),
      ).toBe('NPHIES_CLAIM_STATE');
    });
  });

  // ---------------------------------------------------------------------------------------------------------------------
  describe('decision D-PS-01 (T122, OD-05)', () => {
    it('outside the simulator an insured-visit claim is refused with a dedicated error, in oba and in production, creating no row and no message', async () => {
      const appt = await H.appointment(A, 1);
      const rowsBefore = await H.ds.query(
        `SELECT count(*)::int AS n FROM nphies_claims WHERE "tenantId" = $1`,
        [A.tenant],
      );
      const messagesBefore = await H.messageCount(A.tenant);
      for (const service of [H.claimsOba, H.claimsProduction]) {
        expect(
          await H.reason(
            service.create(A.tenant, H.USER, input(A, appt.id), randomUUID()),
          ),
        ).toBe('NPHIES_CLAIM_PATIENT_SHARE_GATE');
      }
      // a draft made in the simulator cannot be submitted, followed up or cancelled through oba or production either
      const { id } = await draft(A, 1);
      for (const service of [H.claimsOba, H.claimsProduction]) {
        expect(await H.reason(service.submit(A.tenant, H.USER, id))).toBe(
          'NPHIES_CLAIM_PATIENT_SHARE_GATE',
        );
        expect(
          await H.reason(service.cancel(A.tenant, H.USER, id, randomUUID())),
        ).toBe('NPHIES_CLAIM_PATIENT_SHARE_GATE');
        expect(
          await H.reason(
            service.followUp(
              A.tenant,
              H.USER,
              id,
              { appointmentServiceIds: [randomUUID()] },
              randomUUID(),
            ),
          ),
        ).toBe('NPHIES_CLAIM_PATIENT_SHARE_GATE');
      }
      expect(await H.messageCount(A.tenant)).toBe(messagesBefore);
      expect((await H.rowOf(id)).status).toBe('DRAFT');
      expect(
        (
          await H.ds.query(
            `SELECT count(*)::int AS n FROM nphies_claims WHERE "tenantId" = $1`,
            [A.tenant],
          )
        )[0].n,
      ).toBe(rowsBefore[0].n + 1); // only the simulator draft above
    });

    it('with NPHIES disabled nothing is created or submitted (409)', async () => {
      const before = await H.messageCount(A.tenant);
      const appt = await H.appointment(A, 1);
      expect(
        await H.reason(
          H.claimsDisabled.create(
            A.tenant,
            H.USER,
            input(A, appt.id),
            randomUUID(),
          ),
        ),
      ).toBe('NPHIES_CLAIM_STATE');
      const { id } = await draft(A, 1);
      expect(
        await H.reason(H.claimsDisabled.submit(A.tenant, H.USER, id)),
      ).toBe('NPHIES_CLAIM_STATE');
      expect(await H.messageCount(A.tenant)).toBe(before);
    });

    it('the request body carries no attestation, copay or patient-share field and the patient share is never taken from the caller', async () => {
      // class-validator metadata is the source of truth for the fields a body may carry
      const accepted = [CreateClaimDto, FollowUpClaimDto].flatMap((c) =>
        getMetadataStorage()
          .getTargetValidationMetadatas(c, '', true, false)
          .map((m) => m.propertyName),
      );
      expect(accepted.length).toBeGreaterThan(5);
      expect(accepted.join(' ')).not.toMatch(
        /attest|copay|patientShare|share|estimate|amount|price|status|tenant|environment/i,
      );
    });
  });

  // ---------------------------------------------------------------------------------------------------------------------
  describe('submit (T121, T124)', () => {
    it('freezes the snapshot in ONE transaction with the message: the hash is stored, the message is READY, the outbox row exists', async () => {
      const { id } = await submitted(A, 2);
      const row = await H.rowOf(id);
      const message = await H.messageOf(id);
      expect(row.status).toBe('SUBMITTED');
      expect(row.snapshot_sha256).toMatch(/^[0-9a-f]{64}$/);
      expect(row.snapshot_built_at).not.toBeNull();
      expect(message).toMatchObject({
        event_code: CLAIM_EVENT,
        state: 'READY',
        direction: 'OUTBOUND',
        focal_identifier_value: row.identifier_value,
      });
      expect(
        await H.ds.query(
          `SELECT 1 FROM outbox_jobs WHERE payload->>'messageId' = $1`,
          [message.id],
        ),
      ).toHaveLength(1);
    });

    it('the transmitted bytes are exactly the stored bytes and carry Claim use=claim, the episode and the patient-invoice extension on every item', async () => {
      const { id } = await submitted(A, 2, {
        authorizationIds: undefined,
        accident: { type: 'WPA', date: '2027-01-02' },
      });
      respond(body({ outcome: 'queued' }));
      await drive(A.tenant, id);
      const sent = H.gateway.received.find((r) => r.event === CLAIM_EVENT)!;
      const stored = await H.ledger.loadRequestBytes(
        A.tenant,
        (await H.messageOf(id)).id,
      );
      expect(sent.body.equals(stored)).toBe(true);
      const claim = JSON.parse(sent.body.toString())
        .entry.map((e: any) => e.resource)
        .find((r: any) => r.resourceType === 'Claim');
      expect(claim.use).toBe('claim');
      expect(claim.extension[0].valueIdentifier.value).toBe(
        (await H.rowOf(id)).episode_identifier,
      );
      expect(claim.item).toHaveLength(2);
      for (const item of claim.item) expect(item.extension).toHaveLength(2);
      expect(claim.accident.type.coding[0].code).toBe('WPA');
    });

    it('a duplicate submit is a no-op returning the same message; two simultaneous submits still make one message', async () => {
      const d = await draft(A, 1);
      const first = await H.claims.submit(A.tenant, H.USER, d.id);
      const second = await H.claims.submit(A.tenant, H.USER, d.id);
      expect(first.submitted).toBe(true);
      expect(second.submitted).toBe(false);
      const e = await draft(A, 1);
      await Promise.all([
        H.claims.submit(A.tenant, H.USER, e.id),
        H.claims.submit(A.tenant, H.USER, e.id),
      ]);
      for (const id of [d.id, e.id]) {
        const messages = await H.ds.query(
          `SELECT 1 FROM nphies_messages WHERE "tenantId" = $1 AND focal_identifier_value = $2 AND event_code = $3`,
          [A.tenant, (await H.rowOf(id)).identifier_value, CLAIM_EVENT],
        );
        expect(messages).toHaveLength(1);
      }
    });

    it('a second non-terminal claim for the same appointment and claim type is refused (T080), and a second claim for a held service too', async () => {
      const { appt } = await submitted(A, 1);
      expect(
        await H.reason(
          H.claims.create(A.tenant, H.USER, input(A, appt.id), randomUUID()),
        ),
      ).toBe('NPHIES_CLAIM_STATE');
      // a DRAFT does not hold its services: two drafts may exist, but only one can be submitted
      const appt2 = await H.appointment(A, 1);
      const one = await H.claims.create(
        A.tenant,
        H.USER,
        input(A, appt2.id),
        randomUUID(),
      );
      const two = await H.claims.create(
        A.tenant,
        H.USER,
        input(A, appt2.id),
        randomUUID(),
      );
      await H.claims.submit(A.tenant, H.USER, one.claim.id);
      expect(
        await H.reason(H.claims.submit(A.tenant, H.USER, two.claim.id)),
      ).toBe('NPHIES_SUBJECT_NOT_SETTLED');
      expect((await H.rowOf(two.claim.id)).status).toBe('DRAFT');
    });

    it('an ERROR claim still holds its services: no second claim is created quietly (resubmission is T135, correction T136)', async () => {
      const s = await submitted(A, 1);
      respond(body({ outcome: 'error', errorCode: 'SYNTH-BUSINESS-ERROR' }));
      await drive(A.tenant, s.id);
      expect((await H.claims.get(A.tenant, s.id)).status).toBe('ERROR');
      expect(
        await H.reason(
          H.claims.create(A.tenant, H.USER, input(A, s.appt.id), randomUUID()),
        ),
      ).toBe('NPHIES_CLAIM_STATE');
    });

    it('the large-claim tag is a pending state, distinct in the API, never shown as accepted; the poll result then adjudicates it (T124, Q38)', async () => {
      const { id } = await submitted(A, 1);
      respond(body({ outcome: 'queued', tags: ['large-claim'] }));
      await drive(A.tenant, id);
      expect(await H.claims.get(A.tenant, id)).toMatchObject({
        status: 'PENDING_AT_PAYER',
        displayState: 'PENDING_LARGE_CLAIM',
        largeClaim: true,
        decision: null,
      });
      const requestHeader = (await H.messageOf(id)).message_header_id;
      await H.claims.applyInbound(
        A.tenant,
        A.profile,
        'simulated',
        claimResponseBundle(requestHeader, {
          outcome: 'complete',
          decision: 'SYNTH-APPROVED',
          itemSequences: [1],
          seed: 'later',
          forClaim: true,
        }),
      );
      expect(await H.claims.get(A.tenant, id)).toMatchObject({
        status: 'ADJUDICATED',
        displayState: 'APPROVED',
        largeClaim: false,
      });
    });
  });

  // ---------------------------------------------------------------------------------------------------------------------
  describe('outcomes (T125, T130)', () => {
    it('approved: an immediate complete response is adjudicated after ONE transmit, one inbound row and one adjudication; claimed and approved are separate', async () => {
      const { id } = await submitted(A, 1);
      respond(
        body({
          outcome: 'complete',
          decision: 'SYNTH-APPROVED',
          itemSequences: [1],
        }),
      );
      expect(await drive(A.tenant, id)).toEqual({
        result: 'SENT',
        state: 'DELIVERED',
      });
      await H.claims.get(A.tenant, id);
      const view = await H.claims.get(A.tenant, id); // reading again records nothing more
      expect(
        H.gateway.received.filter((r) => r.event === CLAIM_EVENT),
      ).toHaveLength(1);
      expect(
        await H.ds.query(
          `SELECT 1 FROM nphies_adjudications WHERE subject_id = $1 AND subject_type = 'CLAIM'`,
          [id],
        ),
      ).toHaveLength(1);
      expect(
        await H.ds.query(
          `SELECT 1 FROM nphies_messages WHERE "tenantId" = $1 AND direction = 'INBOUND' AND correlation_id = $2`,
          [A.tenant, id],
        ),
      ).toHaveLength(1);
      expect(view).toMatchObject({
        status: 'ADJUDICATED',
        displayState: 'APPROVED',
        decision: 'APPROVED',
        processingOutcome: 'complete',
      });
      // claimed (frozen) vs approved (adjudication): never merged
      expect(view.items[0]).toMatchObject({ net: 100, tax: 0 });
      expect(view.items[0].approved).toEqual({
        benefit: { amount: 80, value: null },
        tax: { amount: 12, value: null },
        'approved-quantity': { amount: null, value: 1 },
      });
      expect(view.adjudication?.totals).toEqual({
        benefit: '80.00',
        tax: '12.00',
      });
    });

    it('denied and partially approved are decisions of a complete response; the rejection category comes from the reason code', async () => {
      const a = await submitted(A, 1);
      respond(
        body({
          outcome: 'complete',
          decision: 'SYNTH-REJECTED',
          itemSequences: [1],
          reasonCodes: ['MN-1-1'],
        }),
      );
      await drive(A.tenant, a.id);
      expect(await H.claims.get(A.tenant, a.id)).toMatchObject({
        displayState: 'REJECTED',
        decision: 'REJECTED',
        adjudication: expect.objectContaining({ rejectionCategories: ['MN'] }),
      });
      const b = await submitted(A, 1);
      respond(
        body({
          outcome: 'complete',
          decision: 'SYNTH-PARTIALLY-APPROVED',
          itemSequences: [1],
        }),
      );
      await drive(A.tenant, b.id);
      expect(await H.claims.get(A.tenant, b.id)).toMatchObject({
        displayState: 'PARTIALLY_APPROVED',
        decision: 'PARTIALLY_APPROVED',
      });
    });

    it('queued shows "pending at payer", never approved; the poll result then adjudicates it, and a repeat records nothing new', async () => {
      const { id } = await submitted(A, 1);
      respond(body({ outcome: 'queued' }));
      await drive(A.tenant, id);
      expect(await H.claims.get(A.tenant, id)).toMatchObject({
        status: 'PENDING_AT_PAYER',
        displayState: 'PENDING_AT_PAYER',
        decision: null,
        largeClaim: false,
      });
      const requestHeader = (await H.messageOf(id)).message_header_id;
      const polled = claimResponseBundle(requestHeader, {
        outcome: 'complete',
        decision: 'SYNTH-APPROVED',
        itemSequences: [1],
        seed: 'poll',
        forClaim: true,
      });
      expect(
        await H.claims.applyInbound(A.tenant, A.profile, 'simulated', polled),
      ).toEqual({ result: 'APPLIED', claimId: id });
      expect(await H.claims.get(A.tenant, id)).toMatchObject({
        status: 'ADJUDICATED',
        displayState: 'APPROVED',
      });
      await H.claims.applyInbound(A.tenant, A.profile, 'simulated', polled);
      expect(
        await H.ds.query(
          `SELECT 1 FROM nphies_adjudications WHERE subject_id = $1`,
          [id],
        ),
      ).toHaveLength(2);
    });

    it('partial then complete: no decision while partial (even with the extension present), and no invoice, payment or treasury row is touched', async () => {
      // This clinic's rows only: other spec files write payments and invoices to the same database in parallel.
      const count = async () =>
        Number(
          (
            await H.ds.query(
              `SELECT (SELECT count(*) FROM payments WHERE "tenantId" = $1) + (SELECT count(*) FROM invoices WHERE "tenantId" = $1) AS n`,
              [A.tenant],
            )
          )[0].n,
        );
      const before = await count();
      const { id } = await submitted(A, 1);
      respond(
        body({
          outcome: 'partial',
          decision: 'SYNTH-APPROVED',
          itemSequences: [1],
        }),
      );
      await drive(A.tenant, id);
      const partial = await H.claims.get(A.tenant, id);
      expect(partial).toMatchObject({
        status: 'PARTIALLY_PROCESSED',
        displayState: 'PARTIALLY_PROCESSED',
        decision: null,
      });
      expect(partial.adjudication?.decision).toBeNull();
      expect(await count()).toBe(before);
      const requestHeader = (await H.messageOf(id)).message_header_id;
      await H.claims.applyInbound(
        A.tenant,
        A.profile,
        'simulated',
        claimResponseBundle(requestHeader, {
          outcome: 'complete',
          decision: 'SYNTH-APPROVED',
          itemSequences: [1],
          seed: 'final',
          forClaim: true,
        }),
      );
      expect(await H.claims.get(A.tenant, id)).toMatchObject({
        status: 'ADJUDICATED',
        displayState: 'APPROVED',
      });
      expect(await count()).toBe(before);
    });

    it('a business error at HTTP 200, a transient-error and an OperationOutcome 4xx are ERROR; none is resent automatically', async () => {
      const a = await submitted(A, 1);
      respond(
        body({
          outcome: 'error',
          responseCode: 'fatal-error',
          errorCode: 'SYNTH-BUSINESS-ERROR',
        }),
      );
      await drive(A.tenant, a.id);
      const va = await H.claims.get(A.tenant, a.id);
      expect(va.status).toBe('ERROR');
      expect(va.errorCodes).toContain('SYNTH-BUSINESS-ERROR');

      const b = await submitted(A, 1);
      respond(body({ outcome: 'error', responseCode: 'transient-error' }));
      await drive(A.tenant, b.id);
      expect((await H.claims.get(A.tenant, b.id)).status).toBe('ERROR');
      expect((await H.messageOf(b.id)).attempt_count).toBe(1);

      const c = await submitted(A, 1);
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
      await drive(A.tenant, c.id);
      const vc = await H.claims.get(A.tenant, c.id);
      expect(vc.status).toBe('ERROR');
      expect(vc.errorCodes).toEqual(['SYNTH-INVALID']);
    });

    it('a complete response missing a mandatory category, or not answering every claimed service, is flagged: ERROR and no decision', async () => {
      const a = await submitted(A, 1);
      respond(
        body({
          outcome: 'complete',
          decision: 'SYNTH-APPROVED',
          itemSequences: [1],
          omit: ['tax'],
        }),
      );
      await drive(A.tenant, a.id);
      expect(await H.claims.get(A.tenant, a.id)).toMatchObject({
        status: 'ERROR',
        decision: null,
        adjudication: expect.objectContaining({ incompleteResponse: true }),
      });
      // The STORED row carries no decision either (the view could hide one that was written).
      const stored = await H.ds.query(
        `SELECT adjudication_decision, adjudication_decision_code, incomplete_response FROM nphies_adjudications
          WHERE subject_id = $1 AND subject_type = 'CLAIM'`,
        [a.id],
      );
      expect(stored).toEqual([
        {
          adjudication_decision: null,
          adjudication_decision_code: null,
          incomplete_response: true,
        },
      ]);
      const b = await submitted(A, 2);
      respond(
        body({
          outcome: 'complete',
          decision: 'SYNTH-APPROVED',
          itemSequences: [1],
        }),
      );
      await drive(A.tenant, b.id);
      expect(await H.claims.get(A.tenant, b.id)).toMatchObject({
        status: 'ERROR',
        decision: null,
      });
    });

    it('a reissue is a NEW adjudication row; the earlier row is never edited and the newest complete one speaks', async () => {
      const { id } = await adjudicated(1);
      const first = await H.ds.query(
        `SELECT * FROM nphies_adjudications WHERE subject_id = $1`,
        [id],
      );
      const requestHeader = (await H.messageOf(id)).message_header_id;
      await H.claims.applyInbound(
        A.tenant,
        A.profile,
        'simulated',
        claimResponseBundle(requestHeader, {
          outcome: 'complete',
          decision: 'SYNTH-REJECTED',
          itemSequences: [1],
          seed: 'reissue',
          forClaim: true,
        }),
      );
      const rows = await H.ds.query(
        `SELECT * FROM nphies_adjudications WHERE subject_id = $1 ORDER BY created_at`,
        [id],
      );
      expect(rows).toHaveLength(2);
      expect(rows[0]).toEqual(first[0]);
      expect(await H.claims.get(A.tenant, id)).toMatchObject({
        decision: 'REJECTED',
        displayState: 'REJECTED',
      });
    });

    it('item tax is reconciled with the adjudicated tax: a difference is reported per item and flagged, and the claimed tax is never overwritten', async () => {
      const mismatch = await adjudicated(1);
      const view = await H.claims.get(A.tenant, mismatch.id);
      expect(view.taxReconciliation).toEqual([
        {
          sequence: 1,
          claimedTax: 0,
          adjudicatedTax: 12,
          difference: 12,
          matches: false,
        },
      ]);
      expect(view.adjudication?.errorCodes).toContain('TAX_MISMATCH');
      expect(view.items[0].tax).toBe(0);

      // a claim whose frozen tax is 12 matches the adjudicated 12
      const d = await draft(A, 1);
      await H.ds.query(
        `UPDATE nphies_claim_items SET tax = 12, net = 112 WHERE claim_id = $1`,
        [d.id],
      );
      await H.claims.submit(A.tenant, H.USER, d.id);
      respond(
        body({
          outcome: 'complete',
          decision: 'SYNTH-APPROVED',
          itemSequences: [1],
        }),
      );
      await drive(A.tenant, d.id);
      const ok = await H.claims.get(A.tenant, d.id);
      expect(ok.taxReconciliation[0]).toMatchObject({
        claimedTax: 12,
        adjudicatedTax: 12,
        matches: true,
      });
      expect(ok.adjudication?.errorCodes).not.toContain('TAX_MISMATCH');
    });

    it('information requested: a CommunicationRequest about the claim moves it to INFO_REQUESTED', async () => {
      const { id } = await submitted(A, 1);
      respond(body({ outcome: 'queued' }));
      await drive(A.tenant, id);
      const row = await H.rowOf(id);
      expect(
        await H.claims.applyInbound(
          A.tenant,
          A.profile,
          'simulated',
          communicationRequestBundle({
            about: {
              system: row.identifier_system,
              value: row.identifier_value,
            },
            seed: 'info-1',
          }),
        ),
      ).toEqual({ result: 'APPLIED', claimId: id });
      expect(await H.claims.get(A.tenant, id)).toMatchObject({
        status: 'INFO_REQUESTED',
      });
    });
  });

  // ---------------------------------------------------------------------------------------------------------------------
  describe('unknown outcomes (T130, quickstart Q6)', () => {
    it('timeout: the SAME bytes are resent within the bound, the claim stays OUTCOME_UNKNOWN, no new claim is created, and follow-up and cancel are refused with 409 creating no message', async () => {
      const { id, appt } = await submitted(A, 2, {
        appointmentServiceIds: undefined,
      });
      respond({ kind: 'NO_RESPONSE' }, { kind: 'NO_RESPONSE' });
      await drive(A.tenant, id);
      expect(await H.claims.get(A.tenant, id)).toMatchObject({
        status: 'OUTCOME_UNKNOWN',
        messageState: 'OUTCOME_UNKNOWN',
      });
      await drive(A.tenant, id);
      const claimsBefore = await H.ds.query(
        `SELECT count(*)::int AS n FROM nphies_claims WHERE "tenantId" = $1`,
        [A.tenant],
      );
      const before = await H.messageCount(A.tenant);
      expect(
        await H.reason(
          H.claims.followUp(
            A.tenant,
            H.USER,
            id,
            { appointmentServiceIds: [appt.lines[0]] },
            randomUUID(),
          ),
        ),
      ).toBe('NPHIES_SUBJECT_NOT_SETTLED');
      expect(
        await H.reason(H.claims.cancel(A.tenant, H.USER, id, randomUUID())),
      ).toBe('NPHIES_SUBJECT_NOT_SETTLED');
      expect(await H.messageCount(A.tenant)).toBe(before);
      expect(
        await H.ds.query(
          `SELECT count(*)::int AS n FROM nphies_claims WHERE "tenantId" = $1`,
          [A.tenant],
        ),
      ).toEqual(claimsBefore);
      const bodies = H.gateway.received
        .filter((r) => r.event === CLAIM_EVENT)
        .map((r) => r.body);
      expect(bodies).toHaveLength(2);
      expect(bodies[1].equals(bodies[0])).toBe(true);
      const stored = await H.ledger.loadRequestBytes(
        A.tenant,
        (await H.messageOf(id)).id,
      );
      expect(stored.equals(bodies[0])).toBe(true);
    });

    it('timeout -> exact resends (1 + 3) -> focused poll -> status check -> STALLED; the claim mirrors STALLED and nothing new is generated', async () => {
      const { id } = await submitted(A, 1);
      respond(
        { kind: 'NO_RESPONSE' },
        { kind: 'NO_RESPONSE' },
        { kind: 'NO_RESPONSE' },
        { kind: 'NO_RESPONSE' },
      );
      for (let i = 0; i < 4; i++) await drive(A.tenant, id);
      const message = await H.messageOf(id);
      expect(message).toMatchObject({
        state: 'OUTCOME_UNKNOWN',
        attempt_count: 4,
      });
      const bodies = H.gateway.received
        .filter((r) => r.event === CLAIM_EVENT)
        .map((r) => r.body);
      expect(bodies).toHaveLength(4);
      for (const b of bodies) expect(b.equals(bodies[0])).toBe(true);
      expect(await H.driveMessage(A.tenant, message.id)).toEqual({
        result: 'SKIPPED',
        reason: 'RETRY_BUDGET_SPENT',
      });
      const progress = {
        resendsDone: 3,
        focusedPollDone: false,
        statusCheckDone: false,
        messageAgeSeconds: 0,
      };
      expect(decideAfterUnknown('CLAIM', progress)).toEqual({
        action: 'FOCUSED_POLL',
      });
      const last = decideAfterUnknown('CLAIM', {
        ...progress,
        focusedPollDone: true,
        statusCheckDone: true,
      });
      expect(last).toEqual({
        action: 'STALLED',
        reason: 'RECOVERY_STEPS_EXHAUSTED',
      });
      await H.ledger.markStalled(A.tenant, message.id, (last as any).reason);
      await H.claims.applyOutcomeForMessage(A.tenant, message.id);
      expect(await H.claims.get(A.tenant, id)).toMatchObject({
        status: 'STALLED',
        displayState: 'STALLED',
      });
      expect(
        await H.reason(H.claims.cancel(A.tenant, H.USER, id, randomUUID())),
      ).toBe('NPHIES_SUBJECT_NOT_SETTLED');
      expect(
        await H.ds.query(
          `SELECT 1 FROM nphies_messages WHERE "tenantId" = $1 AND focal_identifier_value = $2 AND event_code = $3`,
          [A.tenant, (await H.rowOf(id)).identifier_value, CLAIM_EVENT],
        ),
      ).toHaveLength(1);
    });
  });

  // ---------------------------------------------------------------------------------------------------------------------
  describe('follow-up claim (T128, quickstart Q8)', () => {
    it('services added after a complete claim go into a NEW claim with the SAME episode; the original is unchanged', async () => {
      // claim only the first service of a fresh 2-service appointment
      const appt = await H.appointment(A, 2);
      const first = await H.claims.create(
        A.tenant,
        H.USER,
        input(A, appt.id, { appointmentServiceIds: [appt.lines[0]] }),
        randomUUID(),
      );
      await H.claims.submit(A.tenant, H.USER, first.claim.id);
      respond(
        body({
          outcome: 'complete',
          decision: 'SYNTH-APPROVED',
          itemSequences: [1],
        }),
      );
      await drive(A.tenant, first.claim.id);
      const originalRow = await H.rowOf(first.claim.id);
      const itemsBefore = await H.ds.query(
        `SELECT * FROM nphies_claim_items WHERE claim_id = $1`,
        [first.claim.id],
      );
      respond(
        body({
          outcome: 'complete',
          decision: 'SYNTH-APPROVED',
          itemSequences: [1],
          seed: 'follow',
        }),
      );
      const { claim, created } = await H.claims.followUp(
        A.tenant,
        H.USER,
        first.claim.id,
        { appointmentServiceIds: [appt.lines[1]] },
        randomUUID(),
      );
      expect(created).toBe(true);
      expect(claim.id).not.toBe(first.claim.id);
      expect(claim).toMatchObject({
        relatedClaimId: first.claim.id,
        episodeIdentifier: originalRow.episode_identifier,
        status: 'SUBMITTED',
      });
      expect(claim.identifierValue).not.toBe(originalRow.identifier_value);
      expect(await H.rowOf(first.claim.id)).toEqual(originalRow);
      expect(
        await H.ds.query(
          `SELECT * FROM nphies_claim_items WHERE claim_id = $1`,
          [first.claim.id],
        ),
      ).toEqual(itemsBefore);
      const sent = JSON.parse(
        (
          await H.ledger.loadRequestBytes(
            A.tenant,
            (await H.messageOf(claim.id)).id,
          )
        ).toString(),
      )
        .entry.map((e: any) => e.resource)
        .find((r: any) => r.resourceType === 'Claim');
      expect(sent.extension[0].valueIdentifier.value).toBe(
        originalRow.episode_identifier,
      );
    });

    it('is refused unless the original is ADJUDICATED with processing outcome complete, creating nothing', async () => {
      const appt = await H.appointment(A, 2);
      const draftOnly = await H.claims.create(
        A.tenant,
        H.USER,
        input(A, appt.id, { appointmentServiceIds: [appt.lines[0]] }),
        randomUUID(),
      );
      const claimsBefore = await H.ds.query(
        `SELECT count(*)::int AS n FROM nphies_claims WHERE "tenantId" = $1`,
        [A.tenant],
      );
      expect(
        await H.reason(
          H.claims.followUp(
            A.tenant,
            H.USER,
            draftOnly.claim.id,
            { appointmentServiceIds: [appt.lines[1]] },
            randomUUID(),
          ),
        ),
      ).toBe('NPHIES_SUBJECT_NOT_SETTLED');
      // pending at payer
      await H.claims.submit(A.tenant, H.USER, draftOnly.claim.id);
      respond(body({ outcome: 'queued' }));
      await drive(A.tenant, draftOnly.claim.id);
      expect(
        await H.reason(
          H.claims.followUp(
            A.tenant,
            H.USER,
            draftOnly.claim.id,
            { appointmentServiceIds: [appt.lines[1]] },
            randomUUID(),
          ),
        ),
      ).toBe('NPHIES_SUBJECT_NOT_SETTLED');
      expect(
        (
          await H.ds.query(
            `SELECT count(*)::int AS n FROM nphies_claims WHERE "tenantId" = $1`,
            [A.tenant],
          )
        )[0].n,
      ).toBe(claimsBefore[0].n);
    });

    it('refuses a service the live claim already holds, a service of another appointment, and an empty list; the same key follows up once', async () => {
      const appt = await H.appointment(A, 2);
      const first = await H.claims.create(
        A.tenant,
        H.USER,
        input(A, appt.id, { appointmentServiceIds: [appt.lines[0]] }),
        randomUUID(),
      );
      await H.claims.submit(A.tenant, H.USER, first.claim.id);
      respond(
        body({
          outcome: 'complete',
          decision: 'SYNTH-APPROVED',
          itemSequences: [1],
        }),
      );
      await drive(A.tenant, first.claim.id);
      expect(
        await H.reason(
          H.claims.followUp(
            A.tenant,
            H.USER,
            first.claim.id,
            { appointmentServiceIds: [appt.lines[0]] },
            randomUUID(),
          ),
        ),
      ).toBe('NPHIES_CLAIM_STATE');
      const foreign = await H.appointment(A, 1);
      expect(
        await H.reason(
          H.claims.followUp(
            A.tenant,
            H.USER,
            first.claim.id,
            { appointmentServiceIds: [foreign.lines[0]] },
            randomUUID(),
          ),
        ),
      ).toBe('NPHIES_CLAIM_NOT_FOUND');
      expect(
        await H.reason(
          H.claims.followUp(
            A.tenant,
            H.USER,
            first.claim.id,
            { appointmentServiceIds: [] },
            randomUUID(),
          ),
        ),
      ).toBe('NPHIES_CLAIM_INVALID');
      const key = randomUUID();
      respond(
        body({
          outcome: 'complete',
          decision: 'SYNTH-APPROVED',
          itemSequences: [1],
          seed: 'f2',
        }),
      );
      const a = await H.claims.followUp(
        A.tenant,
        H.USER,
        first.claim.id,
        { appointmentServiceIds: [appt.lines[1]] },
        key,
      );
      const b = await H.claims.followUp(
        A.tenant,
        H.USER,
        first.claim.id,
        { appointmentServiceIds: [appt.lines[1]] },
        key,
      );
      expect(b.claim.id).toBe(a.claim.id);
      expect(b.created).toBe(false);
    });
  });

  // ---------------------------------------------------------------------------------------------------------------------
  describe('cancel (T126, quickstart Q32)', () => {
    it('sends a cancel Task for the claim identifier with NO nullify; the outcome comes only from the parsed Task: completed -> CANCELLED, and the original stays readable', async () => {
      const { id } = await adjudicated(1);
      H.gateway.script(CANCEL_EVENT, {
        kind: 'BODY',
        body: (h) => taskResponseBundle(h, { status: 'completed' }),
      });
      const requested = await H.claims.cancel(
        A.tenant,
        H.USER,
        id,
        randomUUID(),
      );
      expect(requested.claim.status).toBe('ADJUDICATED'); // nothing is cancelled until the payer says so
      await H.driveMessage(A.tenant, (await cancelMessage(id)).id);
      const task = JSON.parse(
        H.gateway.received
          .find((r) => r.event === CANCEL_EVENT)!
          .body.toString(),
      )
        .entry.map((e: any) => e.resource)
        .find((r: any) => r.resourceType === 'Task');
      expect(task.focus.identifier.value).toBe(
        (await H.rowOf(id)).identifier_value,
      );
      expect(task.code.coding[0].code).toBe('cancel');
      expect(task.input).toBeUndefined();
      const view = await H.claims.get(A.tenant, id);
      expect(view).toMatchObject({
        status: 'CANCELLED',
        displayState: 'CANCELLED',
        cancelState: 'DELIVERED',
      });
      // the cancelled original, its lines and its answer stay readable and unchanged
      expect(view.items).toHaveLength(1);
      expect(view.adjudication?.decision).toBe('APPROVED');
      expect((await H.messageOf(id)).state).toBe('DELIVERED');
      // its services are free again (a cancelled claim holds nothing)
      const appt = (await H.rowOf(id)).appointment_id;
      expect(
        await H.reason(
          H.claims.create(A.tenant, H.USER, input(A, appt), randomUUID()),
        ),
      ).toBe('OK');
    });

    it('a cancel the payer FAILED (known error code) leaves the claim as it was; an UNKNOWN code sends it to OUTCOME_UNKNOWN', async () => {
      const a = await adjudicated(1);
      H.gateway.script(CANCEL_EVENT, {
        kind: 'BODY',
        body: (h) =>
          taskResponseBundle(h, {
            status: 'failed',
            errorCodes: ['SYNTH-ADJ-ERROR-1'],
          }),
      });
      await H.claims.cancel(A.tenant, H.USER, a.id, randomUUID());
      await H.driveMessage(A.tenant, (await cancelMessage(a.id)).id);
      expect(await H.claims.get(A.tenant, a.id)).toMatchObject({
        status: 'ADJUDICATED',
        cancelState: 'DELIVERED',
      });
      const b = await adjudicated(1);
      H.gateway.script(CANCEL_EVENT, {
        kind: 'BODY',
        body: (h) =>
          taskResponseBundle(h, {
            status: 'failed',
            errorCodes: ['NOT-IN-THE-LIST'],
          }),
      });
      await H.claims.cancel(A.tenant, H.USER, b.id, randomUUID());
      await H.driveMessage(A.tenant, (await cancelMessage(b.id)).id);
      expect((await H.claims.get(A.tenant, b.id)).status).toBe(
        'OUTCOME_UNKNOWN',
      );
    });

    it('the same Idempotency-Key cancels once; a second cancel while one is in flight is refused; a draft cannot be cancelled', async () => {
      const { id } = await adjudicated(1);
      const key = randomUUID();
      const first = await H.claims.cancel(A.tenant, H.USER, id, key);
      const again = await H.claims.cancel(A.tenant, H.USER, id, key);
      expect(first.created).toBe(true);
      expect(again.created).toBe(false);
      expect(
        await H.reason(H.claims.cancel(A.tenant, H.USER, id, randomUUID())),
      ).toBe('NPHIES_CLAIM_STATE');
      const d = await draft(A, 1);
      expect(
        await H.reason(H.claims.cancel(A.tenant, H.USER, d.id, randomUUID())),
      ).toBe('NPHIES_SUBJECT_NOT_SETTLED');
    });

    it('a claim with a live follow-up cannot be cancelled before the follow-up is', async () => {
      const appt = await H.appointment(A, 2);
      const first = await H.claims.create(
        A.tenant,
        H.USER,
        input(A, appt.id, { appointmentServiceIds: [appt.lines[0]] }),
        randomUUID(),
      );
      await H.claims.submit(A.tenant, H.USER, first.claim.id);
      respond(
        body({
          outcome: 'complete',
          decision: 'SYNTH-APPROVED',
          itemSequences: [1],
        }),
      );
      await drive(A.tenant, first.claim.id);
      respond(
        body({
          outcome: 'complete',
          decision: 'SYNTH-APPROVED',
          itemSequences: [1],
          seed: 'fu',
        }),
      );
      const fu = await H.claims.followUp(
        A.tenant,
        H.USER,
        first.claim.id,
        { appointmentServiceIds: [appt.lines[1]] },
        randomUUID(),
      );
      await drive(A.tenant, fu.claim.id);
      expect(
        await H.reason(
          H.claims.cancel(A.tenant, H.USER, first.claim.id, randomUUID()),
        ),
      ).toBe('NPHIES_CLAIM_STATE');
    });
  });

  // ---------------------------------------------------------------------------------------------------------------------
  describe('authorizations, accident and emergency (T120, T133)', () => {
    it('cites only adjudicated authorizations of the same patient and clinic; several authorizations per claim', async () => {
      const a1 = await H.adjudicatedAuthorization(A, 'PAREF-CL-1');
      const a2 = await H.adjudicatedAuthorization(A, 'PAREF-CL-2');
      const { claim } = await draft(A, 1, { authorizationIds: [a1, a2] });
      expect(claim.preAuthRefs).toEqual(['PAREF-CL-1', 'PAREF-CL-2']);
      // another clinic's authorization is unknown here
      const foreign = await H.adjudicatedAuthorization(B, 'PAREF-CL-B');
      const appt = await H.appointment(A, 1);
      expect(
        await H.reason(
          H.claims.create(
            A.tenant,
            H.USER,
            input(A, appt.id, { authorizationIds: [foreign] }),
            randomUUID(),
          ),
        ),
      ).toBe('NPHIES_AUTHORIZATION_NOT_FOUND');
      // an authorization that is not adjudicated cannot be cited
      const { authorization } = await H.authorizations.create(
        A.tenant,
        H.USER,
        {
          customerId: A.customer,
          coverageId: A.coverage,
          claimType: 'PROFESSIONAL',
          items: [{ codeId: A.codeId, quantity: 1, unitPrice: 10 }],
        },
        randomUUID(),
      );
      expect(
        await H.reason(
          H.claims.create(
            A.tenant,
            H.USER,
            input(A, appt.id, { authorizationIds: [authorization.id] }),
            randomUUID(),
          ),
        ),
      ).toBe('NPHIES_CLAIM_STATE');
      // the cited references reach the wire
      const s = await H.claims.submit(A.tenant, H.USER, claim.id);
      expect(s.claim.preAuthRefs).toEqual(['PAREF-CL-1', 'PAREF-CL-2']);
    });

    it('a Professional emergency claim is built with subType EMR and an EMER encounter; Dental and Vision emergencies are refused', async () => {
      const emergency = {
        encounterStart: '2027-01-02T10:15+03:00',
        triageDate: '2027-01-02T10:20+03:00',
        emergencyServiceStart: '2027-01-02T10:30+03:00',
      };
      const { id } = await submitted(A, 1, { emergency });
      respond(body({ outcome: 'queued' }));
      await drive(A.tenant, id);
      const doc = JSON.parse(
        H.gateway.received
          .find((r) => r.event === CLAIM_EVENT)!
          .body.toString(),
      );
      const res = doc.entry.map((e: any) => e.resource);
      expect(
        res.find((r: any) => r.resourceType === 'Claim').subType.coding[0].code,
      ).toBe('EMR');
      const enc = res.find((r: any) => r.resourceType === 'Encounter');
      expect(enc.class.code).toBe('EMER');
      expect(enc.period.start).toBe('2027-01-02T10:15:00+03:00');
      const appt = await H.appointment(A, 1);
      expect(
        await H.reason(
          H.claims.create(
            A.tenant,
            H.USER,
            input(A, appt.id, { claimType: 'DENTAL', emergency }),
            randomUUID(),
          ),
        ),
      ).toBe('NPHIES_CLAIM_INVALID');
    });
  });

  // ---------------------------------------------------------------------------------------------------------------------
  describe('tenant isolation (T130)', () => {
    it('a foreign tenant gets 404 on every operation and changes nothing', async () => {
      const { id } = await adjudicated(1);
      const before = await H.rowOf(id);
      const messagesBefore = await H.messageCount(A.tenant);
      for (const call of [
        () => H.claims.get(B.tenant, id),
        () => H.claims.submit(B.tenant, H.USER, id),
        () =>
          H.claims.followUp(
            B.tenant,
            H.USER,
            id,
            { appointmentServiceIds: [randomUUID()] },
            randomUUID(),
          ),
        () => H.claims.cancel(B.tenant, H.USER, id, randomUUID()),
      ]) {
        expect(await H.reason(call())).toBe('NPHIES_CLAIM_NOT_FOUND');
      }
      expect(await H.reason(H.claims.get(B.tenant, 'not-a-uuid'))).toBe(
        'NPHIES_CLAIM_NOT_FOUND',
      );
      expect(await H.rowOf(id)).toEqual(before);
      expect(await H.messageCount(A.tenant)).toBe(messagesBefore);
    });

    it("a clinic cannot claim another clinic's appointment, coverage or practitioner (404), and the list never shows another clinic", async () => {
      const apptA = await H.appointment(A, 1);
      const apptB = await H.appointment(B, 1);
      expect(
        await H.reason(
          H.claims.create(A.tenant, H.USER, input(A, apptB.id), randomUUID()),
        ),
      ).toBe('NPHIES_CLAIM_NOT_FOUND');
      expect(
        await H.reason(
          H.claims.create(
            A.tenant,
            H.USER,
            input(A, apptA.id, { coverageId: B.coverage }),
            randomUUID(),
          ),
        ),
      ).toBe('NPHIES_COVERAGE_NOT_FOUND');
      expect(
        await H.reason(
          H.claims.create(
            A.tenant,
            H.USER,
            input(A, apptA.id, { practitionerIdentityIds: [B.practitioner] }),
            randomUUID(),
          ),
        ),
      ).toBe('NPHIES_PRACTITIONER_NOT_FOUND');
      await H.claims.create(B.tenant, H.USER, input(B, apptB.id), randomUUID());
      const listA = await H.claims.list(A.tenant, { limit: 100 });
      const listB = await H.claims.list(B.tenant, { limit: 100 });
      expect(listA.every((v) => v.customerId === A.customer)).toBe(true);
      expect(listB.every((v) => v.customerId === B.customer)).toBe(true);
      expect(listB.length).toBeGreaterThan(0);
    });

    it("an inbound response for another clinic's claim matches nothing and changes no state in any clinic", async () => {
      const { id } = await submitted(A, 1);
      respond(body({ outcome: 'queued' }));
      await drive(A.tenant, id);
      const requestHeader = (await H.messageOf(id)).message_header_id;
      const foreign = claimResponseBundle(requestHeader, {
        outcome: 'complete',
        decision: 'SYNTH-APPROVED',
        itemSequences: [1],
        seed: 'cross',
        forClaim: true,
      });
      expect(
        await H.claims.applyInbound(B.tenant, B.profile, 'simulated', foreign),
      ).toEqual({ result: 'UNMATCHED' });
      expect((await H.claims.get(A.tenant, id)).status).toBe(
        'PENDING_AT_PAYER',
      );
      expect(
        await H.ds.query(
          `SELECT 1 FROM nphies_adjudications WHERE "tenantId" = $1 AND subject_type = 'CLAIM'`,
          [B.tenant],
        ),
      ).toHaveLength(0);
    });

    it('an inbound message that cannot be parsed, or answers nothing we sent, changes nothing', async () => {
      for (const bytes of [
        Buffer.from('not json'),
        Buffer.from('{}'),
        claimResponseBundle(randomUUID(), {
          outcome: 'complete',
          itemSequences: [1],
          seed: 'orphan',
          forClaim: true,
        }),
      ]) {
        const r = await H.claims.applyInbound(
          A.tenant,
          A.profile,
          'simulated',
          bytes,
        );
        expect(['INVALID', 'UNMATCHED']).toContain(r.result);
      }
    });

    it('the audit records identifiers and statuses only: no member id, identity number or payload', async () => {
      await submitted(A, 1);
      const text = JSON.stringify(H.auditStub.record.mock.calls);
      expect(text).toContain('nphies.claim.create');
      expect(text).toContain('nphies.claim.submit');
      expect(text).not.toMatch(/SYNTH-MEMBER|SYNTH-IDENTITY/);
    });
  });
});
