/**
 * NPHIES spec 020, tasks T151, T152, T153 (quickstart Q33, Q52): payer communications against REAL Postgres and the
 * SIMULATOR. The object store is a fake that keeps what was uploaded and can refuse a read (an unscanned file). Synthetic
 * data only.
 */
import { randomUUID } from 'node:crypto';

import { claimResponseBundle } from '../test-support/authorization-fixtures';
import { ClaimHarness, ClaimWorld } from '../test-support/claim-harness';
import { communicationRequestBundle } from '../test-support/reconciliation-fixtures';

const PDF = Buffer.concat([
  Buffer.from('%PDF-1.4\n'),
  Buffer.from('synthetic'.repeat(20)),
]);
const PNG = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.alloc(32, 1),
]);
const b64 = (b: Buffer) => b.toString('base64');

describe('NPHIES communications — real Postgres + simulator', () => {
  const H = new ClaimHarness();
  let A: ClaimWorld;
  let B: ClaimWorld;

  const claimIn = async (
    w: ClaimWorld,
    adjudicate: boolean,
    queued = false,
  ) => {
    const appt = await H.appointment(w, 1);
    const { claim } = await H.claims.create(
      w.tenant,
      H.USER,
      {
        appointmentId: appt.id,
        coverageId: w.coverage,
        claimType: 'PROFESSIONAL',
        diagnosisCodeIds: [w.diagnosisId],
        practitionerIdentityIds: [w.practitioner],
      },
      randomUUID(),
    );
    await H.claims.submit(w.tenant, H.USER, claim.id);
    if (queued) {
      H.gateway.script('claim-request', {
        kind: 'BODY',
        body: (h: string) =>
          claimResponseBundle(h, {
            outcome: 'queued',
            itemSequences: [1],
            forClaim: true,
          }),
      });
      await H.driveMessage(w.tenant, (await H.messageOf(claim.id)).id);
    }
    if (adjudicate) {
      H.gateway.script('claim-request', {
        kind: 'BODY',
        body: (h: string) =>
          claimResponseBundle(h, {
            outcome: 'complete',
            decision: 'SYNTH-APPROVED',
            itemSequences: [1],
            forClaim: true,
          }),
      });
      await H.driveMessage(w.tenant, (await H.messageOf(claim.id)).id);
    }
    const row = await H.rowOf(claim.id);
    return {
      id: claim.id as string,
      about: {
        system: row.identifier_system as string,
        value: row.identifier_value as string,
      },
    };
  };
  const requestFor = (about: { system: string; value: string }) =>
    communicationRequestBundle({ seed: `rq-${randomUUID()}`, about });
  const inbound = (w: ClaimWorld, b: { bytes: Buffer }) =>
    H.communications.applyInbound(w.tenant, w.profile, 'simulated', b.bytes);
  const status = async (id: string) => (await H.rowOf(id)).status as string;
  const adjCount = async (id: string) =>
    Number(
      (
        await H.ds.query(
          `SELECT count(*)::int AS n FROM nphies_adjudications WHERE subject_id = $1`,
          [id],
        )
      )[0].n,
    );
  const commMessages = async (w: ClaimWorld) =>
    Number(
      (
        await H.ds.query(
          `SELECT count(*)::int AS n FROM nphies_messages WHERE "tenantId" = $1 AND event_code = 'communication'`,
          [w.tenant],
        )
      )[0].n,
    );

  beforeAll(async () => {
    await H.start();
    A = await H.mkWorld('ca', 'SYNTH-IDENTITY-8000000001');
    B = await H.mkWorld('cb', 'SYNTH-IDENTITY-8000000002');
  });
  beforeEach(() => {
    H.gateway.reset();
    H.switches.entitlement = true;
    H.switches.flag = true;
    H.storageRefuseReads = false;
    H.auditStub.record.mockClear();
  });
  afterAll(async () => {
    await H.stop();
  });

  describe('inbound request (T151, Q33)', () => {
    it('a request about a claim of this clinic becomes an OPEN inbox item and the claim moves to INFO_REQUESTED', async () => {
      const c = await claimIn(A, false, true);
      const r = await inbound(A, requestFor(c.about));
      expect(r.result).toBe('APPLIED');
      expect(await status(c.id)).toBe('INFO_REQUESTED');
      const inbox = await H.communications.list(A.tenant, { status: 'OPEN' });
      expect(inbox).toEqual([
        expect.objectContaining({
          id: r.communicationId,
          direction: 'INBOUND_REQUEST',
          aboutType: 'CLAIM',
          aboutId: c.id,
          status: 'OPEN',
        }),
      ]);
    });

    it('a request about an already ADJUDICATED claim also moves it to INFO_REQUESTED (V2.7 §7.4.1) without erasing the adjudication', async () => {
      const c = await claimIn(A, true);
      expect(await status(c.id)).toBe('ADJUDICATED');
      const before = await adjCount(c.id);
      expect((await inbound(A, requestFor(c.about))).result).toBe('APPLIED');
      expect(await status(c.id)).toBe('INFO_REQUESTED');
      expect(await adjCount(c.id)).toBe(before);
    });

    it('a request about a prior authorization of this clinic is matched too', async () => {
      const { authorization } = await H.authorizations.create(
        A.tenant,
        H.USER,
        {
          customerId: A.customer,
          coverageId: A.coverage,
          claimType: 'PROFESSIONAL',
          serviceDate: '2027-01-05',
          items: [{ codeId: A.codeId, quantity: 1, unitPrice: 100 }],
        },
        randomUUID(),
      );
      await H.authorizations.submit(A.tenant, H.USER, authorization.id);
      const row = (
        await H.ds.query(
          `SELECT identifier_system, identifier_value FROM nphies_authorizations WHERE id = $1`,
          [authorization.id],
        )
      )[0];
      const r = await inbound(
        A,
        requestFor({
          system: row.identifier_system,
          value: row.identifier_value,
        }),
      );
      expect(r.result).toBe('APPLIED');
      const comm = (
        await H.communications.list(A.tenant, { direction: 'INBOUND_REQUEST' })
      ).find((x) => x.aboutId === authorization.id);
      expect(comm).toMatchObject({
        aboutType: 'AUTHORIZATION',
        status: 'OPEN',
      });
    });

    it('an unmatched or foreign request is QUARANTINED and changes no state; a replay creates nothing twice', async () => {
      const mine = await claimIn(A, false);
      const theirs = await claimIn(B, false);
      const stray = requestFor({
        system: theirs.about.system,
        value: theirs.about.value,
      });
      const before = await status(theirs.id);
      expect(await inbound(A, stray)).toEqual({ result: 'QUARANTINED' });
      expect(await status(theirs.id)).toBe(before);
      expect(
        await H.communications.list(A.tenant, { status: 'OPEN' }),
      ).not.toContainEqual(expect.objectContaining({ aboutId: theirs.id }));
      const n = Number(
        (
          await H.ds.query(
            `SELECT count(*)::int AS n FROM nphies_quarantine WHERE "tenantId" = $1 AND sanitized_summary = 'COMMUNICATION_REQUEST_NOT_MATCHED'`,
            [A.tenant],
          )
        )[0].n,
      );
      expect(await inbound(A, stray)).toEqual({ result: 'QUARANTINED' });
      expect(
        Number(
          (
            await H.ds.query(
              `SELECT count(*)::int AS n FROM nphies_quarantine WHERE "tenantId" = $1 AND sanitized_summary = 'COMMUNICATION_REQUEST_NOT_MATCHED'`,
              [A.tenant],
            )
          )[0].n,
        ),
      ).toBe(n);
      const ok = requestFor(mine.about);
      const first = await inbound(A, ok);
      const again = await inbound(A, ok);
      expect(again).toMatchObject({
        result: 'DUPLICATE',
        communicationId: first.communicationId,
      });
      expect(
        await H.communications.list(B.tenant, { status: 'OPEN' }),
      ).not.toContainEqual(
        expect.objectContaining({ id: first.communicationId }),
      );
      expect(
        await H.reason(
          H.communications.get(B.tenant, first.communicationId as string),
        ),
      ).toBe('NPHIES_COMMUNICATION_NOT_FOUND');
    });
  });

  describe('outbound response (T152, Q33)', () => {
    it('answers a request: the message is queued, the inbox item is RESPONDED, and the acknowledgement is transport receipt only', async () => {
      const c = await claimIn(A, true);
      const req = await inbound(A, requestFor(c.about));
      const adjBefore = await adjCount(c.id);
      const key = randomUUID();
      const { communication, created } = await H.communications.respond(
        A.tenant,
        H.USER,
        {
          aboutType: 'CLAIM',
          aboutId: c.id,
          inReplyToCommunicationId: req.communicationId,
          text: 'the report you asked for',
        },
        key,
      );
      expect(created).toBe(true);
      expect(communication).toMatchObject({
        direction: 'OUTBOUND',
        status: 'OPEN',
        aboutType: 'CLAIM',
      });
      expect(
        (await H.communications.get(A.tenant, req.communicationId as string))
          .status,
      ).toBe('RESPONDED');
      // idempotent per Idempotency-Key: same communication, no second message
      const again = await H.communications.respond(
        A.tenant,
        H.USER,
        {
          aboutType: 'CLAIM',
          aboutId: c.id,
          inReplyToCommunicationId: req.communicationId,
          text: 'the report you asked for',
        },
        key,
      );
      expect(again.created).toBe(false);
      expect(again.communication.id).toBe(communication.id);
      expect(await commMessages(A)).toBe(1);

      await H.driveMessage(A.tenant, communication.outboundMessageId as string);
      expect(
        (await H.communications.get(A.tenant, communication.id)).status,
      ).toBe('CLOSED');
      // the acknowledgement never changes the adjudication or what the claim says
      expect(await adjCount(c.id)).toBe(adjBefore);
      expect(await status(c.id)).toBe('INFO_REQUESTED');
      // a reissued ClaimResponse arrives later as a NEW adjudication, through the inbound path
      const header = (await H.messageOf(c.id)).message_header_id;
      const r = await H.claims.applyInbound(
        A.tenant,
        A.profile,
        'simulated',
        claimResponseBundle(header, {
          outcome: 'complete',
          decision: 'SYNTH-PARTIALLY-APPROVED',
          itemSequences: [1],
          seed: 'reissue',
          forClaim: true,
        }),
      );
      expect(r.result).toBe('APPLIED');
      expect(await adjCount(c.id)).toBe(adjBefore + 1);
      const body = JSON.parse(
        H.gateway.received
          .filter((x) => x.event === 'communication')[0]
          .body.toString('utf8'),
      );
      const focus = body.entry[1].resource;
      expect(focus).toMatchObject({
        resourceType: 'Communication',
        status: 'completed',
        payload: [{ contentString: 'the report you asked for' }],
      });
      expect(focus.about[0].identifier.value).toBe(c.about.value);
      expect(focus.inResponseTo).toHaveLength(1);
    });

    it('a provider-initiated Communication about an ADJUDICATED claim is allowed (a partial approval, §7.4.2.3)', async () => {
      const c = await claimIn(A, true);
      const { communication } = await H.communications.respond(
        A.tenant,
        H.USER,
        { aboutType: 'CLAIM', aboutId: c.id, text: 'we dispute line 2' },
        randomUUID(),
      );
      expect(communication.status).toBe('OPEN');
      expect(await status(c.id)).toBe('ADJUDICATED');
      expect(H.auditStub.record).toHaveBeenCalledWith(
        expect.objectContaining({
          action: 'nphies.communication.send',
          actorUserId: H.USER,
        }),
      );
    });

    it("refuses an unsent subject, another clinic, an empty message, an over-long text and a reply to someone else's request", async () => {
      const appt = await H.appointment(A, 1);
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
      const before = await commMessages(A);
      expect(
        await H.reason(
          H.communications.respond(
            A.tenant,
            H.USER,
            { aboutType: 'CLAIM', aboutId: claim.id, text: 'hi' },
            randomUUID(),
          ),
        ),
      ).toBe('NPHIES_COMMUNICATION_INVALID');
      const c = await claimIn(A, true);
      expect(
        await H.reason(
          H.communications.respond(
            B.tenant,
            H.USER,
            { aboutType: 'CLAIM', aboutId: c.id, text: 'hi' },
            randomUUID(),
          ),
        ),
      ).toBe('NPHIES_COMMUNICATION_NOT_FOUND');
      expect(
        await H.reason(
          H.communications.respond(
            A.tenant,
            H.USER,
            { aboutType: 'CLAIM', aboutId: c.id },
            randomUUID(),
          ),
        ),
      ).toBe('NPHIES_COMMUNICATION_INVALID');
      expect(
        await H.reason(
          H.communications.respond(
            A.tenant,
            H.USER,
            { aboutType: 'CLAIM', aboutId: c.id, text: 'x'.repeat(2001) },
            randomUUID(),
          ),
        ),
      ).toBe('NPHIES_COMMUNICATION_INVALID');
      const foreign = await claimIn(B, false);
      const theirs = await inbound(B, requestFor(foreign.about));
      expect(
        await H.reason(
          H.communications.respond(
            A.tenant,
            H.USER,
            {
              aboutType: 'CLAIM',
              aboutId: c.id,
              inReplyToCommunicationId: theirs.communicationId,
              text: 'hi',
            },
            randomUUID(),
          ),
        ),
      ).toBe('NPHIES_COMMUNICATION_NOT_FOUND');
      expect(await commMessages(A)).toBe(before);
    });
  });

  describe('attachments pass the storage policy before anything is queued (T153, Q52)', () => {
    const respondWith = async (
      attachments: Array<{
        title: string;
        mimeType: string;
        dataBase64: string;
      }>,
      id: string,
    ) =>
      H.reason(
        H.communications.respond(
          A.tenant,
          H.USER,
          {
            aboutType: 'CLAIM',
            aboutId: id,
            text: 'see attached',
            attachments,
          },
          randomUUID(),
        ),
      );

    it('an allowed type with matching content is embedded with its exact bytes, and the file went through the store', async () => {
      const c = await claimIn(A, true);
      const { communication } = await H.communications.respond(
        A.tenant,
        H.USER,
        {
          aboutType: 'CLAIM',
          aboutId: c.id,
          attachments: [
            {
              title: 'report.pdf',
              mimeType: 'application/pdf',
              dataBase64: b64(PDF),
            },
          ],
        },
        randomUUID(),
      );
      await H.driveMessage(A.tenant, communication.outboundMessageId as string);
      const doc = JSON.parse(
        H.gateway.received
          .filter((x) => x.event === 'communication')
          .pop()!
          .body.toString('utf8'),
      );
      const att = doc.entry[1].resource.payload[0].contentAttachment;
      expect(att).toMatchObject({
        contentType: 'application/pdf',
        title: 'report.pdf',
      });
      // V2.7 §3.4.1: creation is required, size only goes with a url
      expect(att.creation).toMatch(/^\d{4}-\d{2}-\d{2}T.*(Z|[+-]\d{2}:\d{2})$/);
      expect(att).not.toHaveProperty('size');
      expect(Buffer.from(att.data, 'base64').equals(PDF)).toBe(true);
      expect(H.storageObjects.size).toBeGreaterThan(0);
    });

    it('only the two document types V2.7 §3.4.1 lists (PDF, JPEG) go out: a JPEG is embedded; a genuine PNG that the storage policy allows is refused (T154)', async () => {
      const c = await claimIn(A, true);
      const JPEG = Buffer.concat([
        Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]),
        Buffer.from('JFIF synthetic'),
      ]);
      const before = await commMessages(A);
      const stored = H.storageObjects.size;
      expect(
        await respondWith(
          [{ title: 'a.png', mimeType: 'image/png', dataBase64: b64(PNG) }],
          c.id,
        ),
      ).toBe('NPHIES_COMMUNICATION_INVALID');
      expect(await commMessages(A)).toBe(before);
      // refused BEFORE the store: a type NPHIES does not list is never even uploaded
      expect(H.storageObjects.size).toBe(stored);
      const { communication } = await H.communications.respond(
        A.tenant,
        H.USER,
        {
          aboutType: 'CLAIM',
          aboutId: c.id,
          attachments: [
            { title: 'a.jpg', mimeType: 'image/jpeg', dataBase64: b64(JPEG) },
          ],
        },
        randomUUID(),
      );
      await H.driveMessage(A.tenant, communication.outboundMessageId as string);
      const doc = JSON.parse(
        H.gateway.received
          .filter((x) => x.event === 'communication')
          .pop()!
          .body.toString('utf8'),
      );
      expect(doc.entry[1].resource.payload[0].contentAttachment).toMatchObject({
        contentType: 'image/jpeg',
        title: 'a.jpg',
      });
    });

    it('a disallowed type, a content that does not match its type, an empty and an oversize file are refused; nothing is queued', async () => {
      const c = await claimIn(A, true);
      const before = await commMessages(A);
      expect(
        await respondWith(
          [
            {
              title: 'a.exe',
              mimeType: 'application/x-msdownload',
              dataBase64: b64(PDF),
            },
          ],
          c.id,
        ),
      ).toBe('NPHIES_COMMUNICATION_INVALID');
      expect(
        await respondWith(
          [{ title: 'a.png', mimeType: 'image/png', dataBase64: b64(PDF) }],
          c.id,
        ),
      ).toBe('NPHIES_COMMUNICATION_INVALID');
      expect(
        await respondWith(
          [
            {
              title: 'a.pdf',
              mimeType: 'application/pdf',
              dataBase64: b64(PNG),
            },
          ],
          c.id,
        ),
      ).toBe('NPHIES_COMMUNICATION_INVALID');
      expect(
        await respondWith(
          [{ title: 'a.pdf', mimeType: 'application/pdf', dataBase64: '' }],
          c.id,
        ),
      ).toBe('NPHIES_COMMUNICATION_INVALID');
      expect(
        await respondWith(
          [
            {
              title: 'a.pdf',
              mimeType: 'application/pdf',
              dataBase64: 'not base64!!',
            },
          ],
          c.id,
        ),
      ).toBe('NPHIES_COMMUNICATION_INVALID');
      const huge = Buffer.concat([
        Buffer.from('%PDF-1.4\n'),
        Buffer.alloc(2 * 1024 * 1024 + 1),
      ]);
      expect(
        await respondWith(
          [
            {
              title: 'big.pdf',
              mimeType: 'application/pdf',
              dataBase64: b64(huge),
            },
          ],
          c.id,
        ),
      ).toBe('NPHIES_COMMUNICATION_INVALID');
      const six = Array.from({ length: 6 }, (_, i) => ({
        title: `f${i}.pdf`,
        mimeType: 'application/pdf',
        dataBase64: b64(PDF),
      }));
      expect(await respondWith(six, c.id)).toBe('NPHIES_COMMUNICATION_INVALID');
      expect(await commMessages(A)).toBe(before);
    });

    it('an unscanned or infected stored file (the store refuses the read) is refused 409 and nothing is queued', async () => {
      const c = await claimIn(A, true);
      const before = await commMessages(A);
      H.storageRefuseReads = true;
      expect(
        await respondWith(
          [
            {
              title: 'a.pdf',
              mimeType: 'application/pdf',
              dataBase64: b64(PDF),
            },
          ],
          c.id,
        ),
      ).toBe('NPHIES_COMMUNICATION_INVALID');
      expect(await commMessages(A)).toBe(before);
    });
  });
});
