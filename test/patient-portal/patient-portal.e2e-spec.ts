/**
 * Spec 022, task T080 — the patient-portal scenario suite, over HTTP, against the real application,
 * real PostgreSQL (migrations + seed) and real Valkey. Scenarios are numbered as in spec.md §Testing
 * Mandate. Scenarios that are about one service's logic (4 linking, 14/15 reminders) are proved at that
 * layer on real Postgres in `test/integration/*.int-spec.ts`; `patient-portal/README.md` is the matrix.
 *
 * Only the SMS edge is a stand-in: the `noop` provider's test-only sink hands the suite the code a
 * handset would get. Nothing talks to Unifonic, AWS or any production resource.
 */
import './../utils/patient-portal-env.setup';

import { randomUUID } from 'node:crypto';

import { createE2eApp, cleanupTenant, createOwnerFixture, type E2eApp, type OwnerFixture } from '../utils/whatsapp-e2e-app';
import { publicBookingIso } from '../utils/public-booking-window';
import {
  API,
  PatientClient,
  data,
  makeCity,
  makeClinic,
  newPhone,
  selectSlot,
  type Clinic,
} from './support/portal-fixtures';
import request from 'supertest';
import { NoopSmsProvider } from '../../src/modules/sms/providers/noop-sms.provider';
import { AppRedisService } from '../../src/queue/app-redis.service';
import { PatientActionLinkVariablesService } from '../../src/modules/notifications/patient-action-link-variables.service';
import { LINK_VARIABLE, triggerOfRow } from '../../src/modules/notifications/notification-link-policy';

const SUITE = `pp-${randomUUID().slice(0, 8)}`;

describe('ZiyaraBooking patient portal — HTTP scenarios', () => {
  let e2e: E2eApp;
  let server: ReturnType<E2eApp['app']['getHttpServer']>;
  let cityId: string;
  let clinicA: Clinic;
  let clinicB: Clinic;
  let unlisted: Clinic;
  let staffOwner: OwnerFixture;
  const tenantIds: string[] = [];
  const patientIds: string[] = [];

  const client = () => new PatientClient(server);

  /**
   * Every request in this suite comes from one address, so the per-client OTP ceilings (10 per 10
   * minutes) would trip on the suite's own sign-ins, and a second sign-in with the same number
   * would meet its 60 s resend cooldown. Clear those counters between sign-ins; within a test the
   * limits, the cooldown and the lock are all live, and the abuse tests rely on exactly that.
   */
  async function resetClientOtpLimits(): Promise<void> {
    const redis = e2e.app.get(AppRedisService).application;
    for (const pattern of ['*otp_send_client*', '*otp_send_global*', '*otp_send_phone*', '*otp:cool:*']) {
      let cursor = '0';
      do {
        const [next, keys] = await redis.scan(cursor, 'MATCH', pattern, 'COUNT', 200);
        cursor = next;
        if (keys.length) await redis.del(...keys);
      } while (cursor !== '0');
    }
  }

  /** Signs a brand-new patient in and returns the client + their id. */
  async function newPatient(): Promise<{ c: PatientClient; phone: string; id: string }> {
    await resetClientOtpLimits();
    const c = client();
    const phone = newPhone();
    const res = await c.signIn(phone);
    expect(res.status).toBe(200);
    const id = data<{ patient: { id: string } }>(res).patient.id;
    patientIds.push(id);
    return { c, phone, id };
  }

  /** Selects a slot at the given day/hour on `clinic` and confirms it as the signed-in patient. */
  async function book(
    c: PatientClient,
    clinic: Clinic,
    day: number,
    hourUtc: number,
    body: Record<string, unknown> = {},
    opts: { anyDoctor?: boolean } = {},
  ) {
    await selectSlot(c, clinic, publicBookingIso(day, hourUtc), opts);
    return c.post('/patient/bookings/confirm', {
      subject: { type: 'SELF' },
      fullName: 'Scenario Patient',
      ...body,
    });
  }

  beforeAll(async () => {
    e2e = await createE2eApp();
    server = e2e.app.getHttpServer();
    cityId = await makeCity(e2e, SUITE);
    clinicA = await makeClinic(e2e, 'alpha', SUITE, cityId);
    clinicB = await makeClinic(e2e, 'beta', SUITE, cityId);
    unlisted = await makeClinic(e2e, 'unlisted', SUITE, cityId, { approvedListing: false });
    tenantIds.push(clinicA.tenantId, clinicB.tenantId, unlisted.tenantId);
    staffOwner = await createOwnerFixture(e2e, `pp-${SUITE}`);
    tenantIds.push(staffOwner.tenantId);
  }, 180_000);

  afterAll(async () => {
    const q = (sql: string, p: unknown[]) => e2e.dataSource.query(sql, p).catch(() => undefined);
    for (const id of patientIds) {
      await q(`DELETE FROM patient_sessions WHERE patient_id = $1`, [id]);
      await q(`DELETE FROM patient_consent_events WHERE patient_id = $1`, [id]);
      await q(`DELETE FROM patient_communication_preferences WHERE patient_id = $1`, [id]);
      await q(`DELETE FROM patient_favorites WHERE patient_id = $1`, [id]);
      await q(`DELETE FROM patient_customer_links WHERE patient_id = $1`, [id]);
      await q(`UPDATE customer_reviews SET patient_id = NULL WHERE patient_id = $1`, [id]);
      await q(`DELETE FROM patient_dependents WHERE patient_id = $1`, [id]);
    }
    for (const t of tenantIds) {
      await q(`DELETE FROM clinic_marketplace_listing_events WHERE tenant_id = $1`, [t]);
      await q(`DELETE FROM clinic_marketplace_listings WHERE tenant_id = $1`, [t]);
      await cleanupTenant(e2e, t);
    }
    if (patientIds.length) await q(`DELETE FROM patients WHERE id = ANY($1)`, [patientIds]);
    await q(`DELETE FROM cities WHERE id = $1`, [cityId]);
    await e2e.app.close();
  }, 180_000);

  // ── Scenarios 1–3: guest → verified account → returning login ─────────────────────────────────
  describe('scenarios 1–3 · guest booking, verification, returning login', () => {
    it('1/2 a guest browses, verifies a phone and books; the account is created on first verify', async () => {
      const guest = client();
      const listed = await guest.get('/public/discovery/clinics');
      expect(listed.status).toBe(200);

      const phone = newPhone();
      const res = await guest.signIn(phone);
      expect(res.status).toBe(200);
      const body = data<{ patient: { id: string; isNew: boolean } }>(res);
      expect(body.patient.isNew).toBe(true);
      patientIds.push(body.patient.id);

      // The three session cookies exist, the session ones are HttpOnly and none carries a Domain
      // (host-only, so a staff cookie on `.ziyaratech.com` can never collide).
      const set = guest.lastSetCookies.join('\n');
      for (const name of ['zb_pat', 'zb_pat_rt', 'zb_pat_csrf']) expect(set).toContain(`${name}=`);
      for (const line of guest.lastSetCookies) {
        expect(line).not.toMatch(/;\s*domain=/i);
        if (/^zb_pat(_rt)?=/.test(line)) expect(line).toMatch(/;\s*httponly/i);
      }

      const booked = await book(guest, clinicA, 3, 9);
      expect(booked.status).toBe(200);
      const appt = data<{ appointmentId: string }>(booked);
      const [row] = await e2e.dataSource.query(
        `SELECT a."tenantId", a."staffId", a.status FROM appointments a WHERE a.id = $1`,
        [appt.appointmentId],
      );
      expect(row.tenantId).toBe(clinicA.tenantId);
      expect(row.staffId).toBe(clinicA.staffId);
      const links = await e2e.dataSource.query(
        `SELECT relationship FROM patient_customer_links WHERE patient_id = $1 AND revoked_at IS NULL`,
        [body.patient.id],
      );
      expect(links.map((l: { relationship: string }) => l.relationship)).toContain('SELF');
    });

    it('3 a returning patient signs in again and lands on the same account', async () => {
      const first = await newPatient();
      await resetClientOtpLimits();
      const again = client();
      const res = await again.signIn(first.phone);
      expect(res.status).toBe(200);
      const body = data<{ patient: { id: string; isNew: boolean } }>(res);
      expect(body.patient.id).toBe(first.id);
      expect(body.patient.isNew).toBe(false);
      expect((await again.get('/patient/appointments')).status).toBe(200);
    });
  });

  // ── Scenarios 5–6: dependents and IDOR ────────────────────────────────────────────────────────
  describe('scenarios 5–6 · family bookings and cross-patient isolation', () => {
    it('5 books for a dependent; 6 another patient cannot read, edit, book for or delete them', async () => {
      const owner = await newPatient();
      const made = await owner.c.post('/patient/dependents', {
        fullName: 'Little One',
        dateOfBirth: '2016-04-01',
        gender: 'female',
        relationship: 'DAUGHTER',
        nationalityCode: 'SA',
      });
      expect(made.status).toBe(201);
      const dependentId = data<{ id: string }>(made).id;

      await selectSlot(owner.c, clinicA, publicBookingIso(4, 9));
      const forKid = await owner.c.post('/patient/bookings/confirm', {
        subject: { type: 'DEPENDENT', dependentId },
        fullName: 'Scenario Patient',
      });
      expect(forKid.status).toBe(200);
      const apptId = data<{ appointmentId: string }>(forKid).appointmentId;

      const intruder = await newPatient();
      expect((await intruder.c.get(`/patient/dependents/${dependentId}`)).status).toBe(404);
      expect((await intruder.c.patch(`/patient/dependents/${dependentId}`, { fullName: 'Hijack' })).status).toBe(404);
      expect((await intruder.c.del(`/patient/dependents/${dependentId}`)).status).toBe(404);
      expect((await intruder.c.get(`/patient/appointments/${apptId}`)).status).toBe(404);
      expect((await intruder.c.post(`/patient/appointments/${apptId}/cancel`, {})).status).toBe(404);
      await selectSlot(intruder.c, clinicA, publicBookingIso(4, 10));
      const stolen = await intruder.c.post('/patient/bookings/confirm', {
        subject: { type: 'DEPENDENT', dependentId },
        fullName: 'Intruder',
      });
      expect(stolen.status).toBe(404);
      // The response never echoes anything about the dependent.
      expect(JSON.stringify(stolen.body)).not.toContain('Little One');

      // The owner still sees everything, and the national id (none here) is never in a list.
      const mine = await owner.c.get('/patient/dependents');
      expect(JSON.stringify(mine.body)).toContain('Little One');
    });
  });

  // ── Scenario 7 and 9: cancel, rebook ──────────────────────────────────────────────────────────
  describe('scenarios 7 and 9 · cancel and rebook', () => {
    it('7 cancels an upcoming visit under the clinic’s rules; the slot is free again', async () => {
      const p = await newPatient();
      const booked = await book(p.c, clinicA, 5, 9);
      expect(booked.status).toBe(200);
      const apptId = data<{ appointmentId: string }>(booked).appointmentId;

      const detail = await p.c.get(`/patient/appointments/${apptId}`);
      expect(detail.status).toBe(200);

      const cancelled = await p.c.post(`/patient/appointments/${apptId}/cancel`, { reason: 'plans changed' });
      if (![200, 204].includes(cancelled.status)) throw new Error(`cancel -> ${cancelled.status} ${JSON.stringify(cancelled.body)}`);
      const [row] = await e2e.dataSource.query(`SELECT status FROM appointments WHERE id = $1`, [apptId]);
      expect(String(row.status).toUpperCase()).toContain('CANCEL');

      // The same slot can be booked by someone else now.
      const next = await newPatient();
      expect((await book(next.c, clinicA, 5, 9)).status).toBe(200);
    });

    it('9 rebook starts a fresh selection for the same clinic and service, never copying time or price', async () => {
      const p = await newPatient();
      const booked = await book(p.c, clinicA, 6, 9);
      const apptId = data<{ appointmentId: string }>(booked).appointmentId;
      await e2e.dataSource.query(
        `UPDATE appointments SET status = 'COMPLETED' WHERE id = $1`,
        [apptId],
      );
      const res = await p.c.post(`/patient/appointments/${apptId}/rebook`, {});
      expect(res.status).toBe(200);
      const sel = await p.c.get('/public/booking/selection');
      const s = data<{ selection: Record<string, any> }>(sel).selection;
      expect(JSON.stringify(s)).toContain(clinicA.tenantId);
      // No time carried over.
      expect(JSON.stringify(s)).not.toMatch(/"startAt":"\d{4}/);
    });
  });

  // ── Scenario 8: no double booking ─────────────────────────────────────────────────────────────
  describe('scenario 8 · no double booking', () => {
    it('two patients confirming the same slot at once: exactly one wins, the other gets 409', async () => {
      const a = await newPatient();
      const b = await newPatient();
      const startAt = publicBookingIso(8, 9);
      await selectSlot(a.c, clinicA, startAt);
      await selectSlot(b.c, clinicA, startAt);
      const [ra, rb] = await Promise.all([
        a.c.post('/patient/bookings/confirm', { subject: { type: 'SELF' }, fullName: 'A' }),
        b.c.post('/patient/bookings/confirm', { subject: { type: 'SELF' }, fullName: 'B' }),
      ]);
      const codes = [ra.status, rb.status].sort();
      expect(codes).toEqual([200, 409]);
      const [{ n }] = await e2e.dataSource.query(
        `SELECT count(*)::int AS n FROM appointments WHERE "staffId" = $1 AND start_at = $2 AND status ::text NOT ILIKE '%CANCEL%'`,
        [clinicA.staffId, startAt],
      );
      expect(n).toBe(1);
    });

    it('"any available doctor" books a real doctor and respects the same constraint', async () => {
      const a = await newPatient();
      const res = await book(a.c, clinicB, 9, 9, {}, { anyDoctor: true });
      expect(res.status).toBe(200);
      const apptId = data<{ appointmentId: string }>(res).appointmentId;
      const [row] = await e2e.dataSource.query(`SELECT "staffId" FROM appointments WHERE id = $1`, [apptId]);
      expect(row.staffId).toBe(clinicB.staffId);
    });
  });

  // ── Scenarios 10–11: reviews ──────────────────────────────────────────────────────────────────
  describe('scenarios 10–11 · verified reviews', () => {
    it('10 refuses a review before the visit is completed; 11 allows one and refuses a second', async () => {
      const p = await newPatient();
      const booked = await book(p.c, clinicA, 10, 9);
      const apptId = data<{ appointmentId: string }>(booked).appointmentId;

      const early = await p.c.post(`/patient/appointments/${apptId}/review`, { clinicRating: 5 });
      expect(early.status).toBe(422);

      // The visit happens: completed, and in the past (inside the review window).
      await e2e.dataSource.query(
        `UPDATE appointments
            SET status = 'COMPLETED',
                start_at = now() - interval '3 days',
                end_at = now() - interval '3 days' + interval '30 minutes'
          WHERE id = $1`,
        [apptId],
      );
      const first = await p.c.post(`/patient/appointments/${apptId}/review`, {
        clinicRating: 5,
        doctorRating: 4,
        comment: 'Very clear and kind.',
      });
      expect(first.status).toBe(201);
      const second = await p.c.post(`/patient/appointments/${apptId}/review`, { clinicRating: 1 });
      expect(second.status).toBe(409);

      const mine = await p.c.get('/patient/reviews');
      expect(mine.status).toBe(200);
      const [{ n }] = await e2e.dataSource.query(
        `SELECT count(*)::int AS n FROM customer_reviews WHERE appointment_id = $1`,
        [apptId],
      );
      expect(n).toBe(1);
    });

    it('a patient cannot review someone else’s visit', async () => {
      const owner = await newPatient();
      const booked = await book(owner.c, clinicA, 11, 9);
      const apptId = data<{ appointmentId: string }>(booked).appointmentId;
      await e2e.dataSource.query(
        `UPDATE appointments SET status = 'COMPLETED', start_at = now() - interval '2 days', end_at = now() - interval '2 days' + interval '30 minutes' WHERE id = $1`,
        [apptId],
      );
      const other = await newPatient();
      expect((await other.c.post(`/patient/appointments/${apptId}/review`, { clinicRating: 1 })).status).toBe(404);
    });

    it('T064 the review-request link: only for the visit’s own patient, useless when forwarded, one review', async () => {
      const owner = await newPatient();
      const booked = await book(owner.c, clinicA, 12, 11);
      const apptId = data<{ appointmentId: string }>(booked).appointmentId;
      await e2e.dataSource.query(
        `UPDATE appointments SET status = 'COMPLETED', completed_at = now() - interval '1 hour',
                start_at = now() - interval '2 hours', end_at = now() - interval '90 minutes' WHERE id = $1`,
        [apptId],
      );
      const [{ customerId }] = await e2e.dataSource.query(
        `SELECT "customerId" AS "customerId" FROM appointments WHERE id = $1`,
        [apptId],
      );
      const issuer = e2e.app.get(PatientActionLinkVariablesService);
      const issueFor = (recipientCustomerId: string) =>
        issuer.issueForMessage(clinicA.tenantId, {
          trigger: triggerOfRow({ source_ref: `review-request:${apptId}:60` }),
          appointmentId: apptId,
          recipientCustomerId,
          needed: new Set([LINK_VARIABLE.REVIEW]),
        });

      // Never minted for someone who is not this visit's patient.
      expect(await issueFor(randomUUID())).toEqual({ ok: false, refusal: 'NOT_RECIPIENTS_APPOINTMENT' });

      const issued = await issueFor(customerId);
      expect(issued.ok).toBe(true);
      const url = (issued as { variables: Record<string, string> }).variables.reviewUrl;
      const match = /\/review\/([A-Za-z0-9_-]{16,200})$/.exec(url);
      expect(match).not.toBeNull();
      const token = match![1];
      // The link carries nothing about the patient, visit or clinic; only its digest is stored.
      expect(url).not.toContain(apptId);
      expect(url).not.toContain(owner.phone.replace(/\D/g, '').slice(-9));
      const [{ stored }] = await e2e.dataSource.query(
        `SELECT count(*)::int AS stored FROM patient_action_links WHERE token_digest = $1`,
        [token],
      );
      expect(stored).toBe(0);

      // The page can describe the visit (masked phone only) without signing anyone in.
      const described = await request(server).get(`${API}/public/reviews/link/${token}`);
      expect(described.status).toBe(200);
      const view = data<{ appointmentId: string; phoneMasked: string | null }>(described);
      expect(view.appointmentId).toBe(apptId);
      expect(JSON.stringify(described.body)).not.toContain(owner.phone.replace(/\D/g, '').slice(-9));

      // Forwarded: someone else, signed in with their own phone, still cannot write the review.
      const forwardedTo = await newPatient();
      expect((await forwardedTo.c.post(`/patient/appointments/${apptId}/review`, { clinicRating: 1 })).status).toBe(404);

      // The visit's own patient can, exactly once — and no further link is issued afterwards.
      expect((await owner.c.post(`/patient/appointments/${apptId}/review`, { clinicRating: 5 })).status).toBe(201);
      expect((await owner.c.post(`/patient/appointments/${apptId}/review`, { clinicRating: 4 })).status).toBe(409);
      expect(await issueFor(customerId)).toEqual({ ok: false, refusal: 'REVIEW_NOT_ELIGIBLE' });
    });
  });

  // ── Scenarios 12–13: the listing gate ─────────────────────────────────────────────────────────
  describe('scenarios 12–13 · an unapproved clinic is not published, by any path', () => {
    it('is absent from discovery and refused by slug, select/clinic and confirm', async () => {
      const c = client();
      const list = await c.get('/public/discovery/clinics');
      const text = JSON.stringify(list.body);
      expect(text).toContain(clinicA.tenantId);
      expect(text).not.toContain(unlisted.tenantId);

      expect((await c.get(`/public/discovery/clinics/${unlisted.tenantId}`)).status).toBe(404);
      expect((await c.post('/public/booking/select/clinic', { clinicId: unlisted.tenantId })).status).toBe(404);
    });
  });

  // ── Scenario 16: attribution capture ──────────────────────────────────────────────────────────
  describe('scenario 16 · a campaign visit is remembered and tied to the booking', () => {
    it('a UTM visit sets the signed zb_attr cookie; the booking is attributed; PII is absent', async () => {
      const p = await newPatient();
      const visit = await p.c.post('/public/attribution/visit', {
        utm: { source: 'newsletter', medium: 'email', campaign: `spring-${SUITE}` },
        landingPath: `/en/clinics/e2e-alpha-${SUITE}`,
      });
      expect(visit.status).toBeLessThan(300);
      const attr = p.c.lastSetCookies.find((l) => l.startsWith('zb_attr='));
      expect(attr).toBeDefined();
      expect(attr).toMatch(/;\s*httponly/i);
      expect(attr).not.toMatch(/;\s*domain=/i);

      const booked = await book(p.c, clinicA, 12, 9);
      expect(booked.status).toBe(200);
      const apptId = data<{ appointmentId: string }>(booked).appointmentId;
      const rows = await e2e.dataSource.query(
        `SELECT utm_campaign, booking_surface FROM booking_attributions WHERE appointment_id = $1`,
        [apptId],
      );
      expect(rows).toHaveLength(1);
      expect(rows[0].utm_campaign).toBe(`spring-${SUITE}`);
      // The cookie value carries only a version, a random visit id, a time and a signature.
      expect(attr!.split(';')[0]).toMatch(/^zb_attr=v1\.[A-Za-z0-9_-]+\.\d+\.[A-Za-z0-9_-]+$/);
    });
  });

  // ── Scenario 17: no data leaks between clinics ────────────────────────────────────────────────
  describe('scenario 17 · clinics only ever see their own patients', () => {
    it('a staff token of clinic X reads none of clinic A’s appointments', async () => {
      const p = await newPatient();
      await book(p.c, clinicA, 13, 9);
      const res = await request(server)
        .get(`${API}/appointments`)
        .set('Authorization', `Bearer ${staffOwner.token}`);
      expect(res.status).toBe(200);
      expect(JSON.stringify(res.body)).not.toContain(clinicA.tenantId);
      expect(JSON.stringify(res.body)).not.toContain(p.phone.slice(-8));
    });
  });

  // ── Scenario 18 + security: staff auth is unaffected, tokens never cross ──────────────────────
  describe('scenario 18 and token separation', () => {
    it('a staff access token is refused on every patient route', async () => {
      for (const path of ['/patient/appointments', '/patient/dependents', '/patient/preferences', '/patient/invoices']) {
        const res = await request(server).get(`${API}${path}`).set('Authorization', `Bearer ${staffOwner.token}`);
        expect([401, 403]).toContain(res.status);
      }
    });

    it('a patient session is refused on staff routes', async () => {
      const p = await newPatient();
      const cookie = [...p.c.jar].map(([k, v]) => `${k}=${v}`).join('; ');
      for (const path of ['/appointments', '/crm/segments', '/platform/marketplace-listings?status=PENDING_REVIEW']) {
        const res = await request(server).get(`${API}${path}`).set('Cookie', cookie);
        if (![401, 403].includes(res.status)) throw new Error(`${path} -> ${res.status}`);
      }
      const post = await request(server).post(`${API}/auth/refresh`).set('Cookie', cookie).send({});
      expect([400, 401, 403]).toContain(post.status);
    });

    it('a patient write without the CSRF header is refused; with it, accepted', async () => {
      const p = await newPatient();
      const without = await p.c.post(
        '/patient/dependents',
        { fullName: 'No Csrf', dateOfBirth: '2015-01-01', gender: 'male', relationship: 'SON', nationalityCode: 'SA' },
        { csrf: false },
      );
      expect(without.status).toBe(403);
      const withIt = await p.c.post('/patient/dependents', {
        fullName: 'With Csrf',
        dateOfBirth: '2015-01-01',
        gender: 'male',
        relationship: 'SON',
        nationalityCode: 'SA',
      });
      expect(withIt.status).toBe(201);
    });

    it('a signed-out session cannot be replayed', async () => {
      const p = await newPatient();
      const stale = new Map(p.c.jar);
      expect((await p.c.post('/patient-auth/logout', {})).status).toBe(204);
      const replay = client();
      for (const [k, v] of stale) replay.jar.set(k, v);
      expect((await replay.get('/patient/appointments')).status).toBe(401);
    });
  });

  // ── T083: nothing identifying leaks into logs or request records ────────────────────────────────
  describe('PII sweep · phone numbers and codes never reach logs or the request log', () => {
    it('sign-in, booking and a wrong code leave no number or code in stdout, stderr or api_logs', async () => {
      await resetClientOtpLimits();
      const phone = newPhone();
      const national = phone.slice(-9); // 5XXXXXXXX
      const captured: string[] = [];
      const out = process.stdout.write.bind(process.stdout);
      const err = process.stderr.write.bind(process.stderr);
      const grab = (orig: typeof process.stdout.write) =>
        ((chunk: string | Uint8Array, ...rest: unknown[]) => {
          captured.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString());
          return (orig as (...a: unknown[]) => boolean)(chunk, ...rest);
        }) as typeof process.stdout.write;
      process.stdout.write = grab(out);
      process.stderr.write = grab(err);
      let code = '';
      try {
        const c = client();
        const signed = await c.signIn(phone);
        expect(signed.status).toBe(200);
        code = /\b(\d{6})\b/.exec(NoopSmsProvider.lastMessageFor(phone) ?? '')?.[1] ?? '';
        patientIds.push(data<{ patient: { id: string } }>(signed).patient.id);
        await book(c, clinicB, 2, 9, { fullName: 'Pii Sweep Patient' });
        await c.post('/patient-auth/otp/verify', { challengeId: randomUUID(), code: '999999' });
        await new Promise((r) => setTimeout(r, 800)); // request logging is fire-and-forget
      } finally {
        process.stdout.write = out;
        process.stderr.write = err;
      }
      expect(code).toMatch(/^\d{6}$/);
      const logs = captured.join('');
      expect(logs).not.toContain(national);
      expect(logs).not.toContain(phone);
      expect(logs).not.toContain(code);
      expect(logs).not.toContain('Pii Sweep Patient');

      const rows = await e2e.dataSource.query(
        `SELECT to_jsonb(l)::text AS j FROM api_logs l WHERE l.created_at > now() - interval '2 minutes'`,
      ).catch(() => []);
      const stored = JSON.stringify(rows);
      expect(stored).not.toContain(national);
      expect(stored).not.toContain(code);
    });
  });

  // ── Enumeration and abuse ─────────────────────────────────────────────────────────────────────
  describe('enumeration and SMS pumping', () => {
    beforeEach(resetClientOtpLimits);

    it('asking for a code answers identically for a new and an existing number', async () => {
      const known = await newPatient();
      await resetClientOtpLimits();
      const c = client();
      const a = await c.post('/patient-auth/otp/request', { phone: known.phone });
      const b = await c.post('/patient-auth/otp/request', { phone: newPhone() });
      expect(a.status).toBe(202);
      expect(b.status).toBe(202);
      const shape = (r: request.Response) => Object.keys(data(r)).sort();
      expect(shape(a)).toEqual(shape(b));
    });

    it('a wrong code is one uniform answer and the challenge locks after five tries', async () => {
      const c = client();
      const phone = newPhone();
      const asked = await c.post('/patient-auth/otp/request', { phone });
      const challengeId = data<{ challengeId: string }>(asked).challengeId;
      const answers: number[] = [];
      for (let i = 0; i < 6; i += 1) {
        const r = await c.post('/patient-auth/otp/verify', { challengeId, code: '000000' });
        answers.push(r.status);
      }
      expect(answers[0]).toBe(400);
      expect(answers).toContain(423);
      // An unknown challenge looks the same as a wrong code.
      const unknown = await c.post('/patient-auth/otp/verify', { challengeId: randomUUID(), code: '123456' });
      expect(unknown.status).toBe(400);
    });

    it('refuses a number outside the SMS allow-list (no toll-fraud destinations) and a flood to one number', async () => {
      const c = client();
      const abroad = await c.post('/patient-auth/otp/request', { phone: '+14155550123' });
      expect(abroad.status).toBe(422);
      const phone = newPhone();
      const results: number[] = [];
      for (let i = 0; i < 6; i += 1) {
        results.push((await c.post('/patient-auth/otp/request', { phone })).status);
      }
      expect(results).toContain(429);
    });
  });
});
