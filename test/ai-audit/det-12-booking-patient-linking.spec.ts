/**
 * Who a booking belongs to, proven from the patient's message to the database rows.
 *
 *  WEB-*   the website assistant: a signed-in patient's verified mobile number is used without
 *          being asked for, typed, or shown to the model; an anonymous chat has none;
 *  WA-*    the WhatsApp assistant: the number the message came from is the patient's number, and
 *          an ID the clinic already knows puts the visit on that patient's record;
 *  DUP-*   no second record for the same person, also when two bookings race;
 *  ASK-*   neither assistant ever sends a question for a patient file number;
 *  REG-*   the clinic's CR and VAT numbers reach the marketplace from the one place they are kept.
 *
 * The "model" is a scripted double that does what it is told. This file proves the SERVER.
 */
import '../utils/patient-portal-env.setup';

import {
  bootAudit,
  firstFullDay,
  gatewayTurn,
  whatsappTurn,
  type AuditRuntime,
} from './fixtures/audit-runtime';
import {
  ReactiveProvider,
  lastToolResult,
  scriptedToolCall as call,
  toolResultsIn,
  type ReactiveHandler,
} from './fixtures/reactive-provider';
import {
  PatientClient,
  data,
  newPhone,
} from '../patient-portal/support/portal-fixtures';
import { newIdNumber } from '../utils/patient-identity';
import { WsAuthService } from '../../src/modules/ai-realtime/ws-auth.service';
import { TaxProfileService } from '../../src/modules/payments/tax-profile.service';
import type { AiCompletionRequest } from '../../src/modules/ai/providers/ai-provider.interface';
import type { AuthenticatedUser } from '../../src/modules/auth/interfaces/authenticated-user.interface';

const FLAG = 'PUBLIC_AI_BOOKING_REQUIRE_VERIFIED_PATIENT';
const resultOf = (req: AiCompletionRequest, name: string) =>
  toolResultsIn(req).find((r) => r.name === name)?.json;
const optionIn = (
  r: { options?: { id: string; name: string }[] },
  name: string,
) => r.options?.find((o) => o.name.includes(name))?.id;

/** A browser tab: the REST cookies and the assistant chat of one visitor. */
interface Tab {
  http: PatientClient;
  guest: AuthenticatedUser;
  conversationId?: string;
}

describe('Booking: the right patient, the right number, no duplicates (det-12)', () => {
  let rt: AuditRuntime;
  let model: ReactiveProvider;
  const q = (sql: string, p: unknown[] = []) =>
    rt.harness.dataSource.query(sql, p);
  const savedFlag = process.env[FLAG];

  beforeAll(async () => {
    rt = await bootAudit();
    model = new ReactiveProvider();
    rt.use(model);
    for (const c of [rt.seed.full, rt.seed.b, rt.seed.empty]) {
      await q(
        `INSERT INTO clinic_marketplace_listings (tenant_id, status, decided_at) VALUES ($1,'APPROVED',now())
         ON CONFLICT (tenant_id) DO UPDATE SET status='APPROVED'`,
        [c.tenantId],
      );
    }
  }, 180_000);
  afterEach(() => {
    if (savedFlag === undefined) delete process.env[FLAG];
    else process.env[FLAG] = savedFlag;
  });
  afterAll(async () => {
    await rt?.close();
  }, 60_000);

  // ── helpers ───────────────────────────────────────────────────────────────
  const one = async (sql: string, p: unknown[]) => (await q(sql, p))[0];
  const person = (id: string) =>
    one(
      `SELECT id, full_name, phone, national_id, source, "tenantId" AS tenant FROM customers WHERE id=$1`,
      [id],
    );
  const withId = (tenant: string, number: string) =>
    q(
      `SELECT id FROM customers WHERE "tenantId"=$1 AND national_id=$2 AND deleted_at IS NULL`,
      [tenant, number],
    );
  const withPhone = (tenant: string, phone: string) =>
    q(
      `SELECT id FROM customers WHERE "tenantId"=$1 AND phone=$2 AND deleted_at IS NULL`,
      [tenant, phone],
    );
  const appointment = (id: string) =>
    one(
      `SELECT "customerId" AS customer, notes FROM appointments WHERE id=$1`,
      [id],
    );

  async function addPatient(
    tenant: string,
    p: { name: string; phone: string; id?: string },
  ): Promise<string> {
    const row = await one(
      `INSERT INTO customers ("tenantId", full_name, phone, national_id, national_id_type, source)
       VALUES ($1,$2,$3,$4,$5,'manual') RETURNING id`,
      [tenant, p.name, p.phone, p.id ?? null, p.id ? 'NATIONAL_ID' : null],
    );
    return row.id;
  }

  async function openTab(): Promise<Tab> {
    const http = new PatientClient(rt.harness.app.getHttpServer());
    expect((await http.post('/public/guest/session', {})).status).toBe(200);
    const guest = await rt.harness.app.get(WsAuthService).authenticate({
      handshake: {
        auth: {},
        headers: { cookie: `guest_token=${http.jar.get('guest_token')}` },
        query: {},
      },
    } as never);
    return { http, guest };
  }

  async function say(tab: Tab, content: string) {
    const r = await gatewayTurn(rt, tab.guest, {
      content,
      aiConversationId: tab.conversationId,
      channel: 'WEBSITE',
    });
    tab.conversationId = r.aiConversationId ?? tab.conversationId;
    return r;
  }

  async function tool(
    tab: Tab,
    name: string,
    args: Record<string, unknown>,
    text = `(test) ${name}`,
  ) {
    model.setHandler((req) =>
      resultOf(req, name)
        ? { content: 'ok' }
        : { toolCalls: [call(name, args)] },
    );
    await say(tab, text);
    return lastToolResult(model.capturedRequests, name);
  }

  async function chooseSlot(tab: Tab, nth = 0) {
    const { full } = rt.seed;
    const staffId = full.doctorStaffIds.omar;
    await tool(tab, 'select_clinic', { clinicId: full.tenantId });
    await tool(tab, 'select_branch', { branchId: full.branchId });
    await tool(tab, 'select_service', {
      serviceIds: [full.serviceIds.cleaning],
    });
    await tool(tab, 'select_doctor', { staffId });
    const avail = await tool(tab, 'search_public_availability', {
      branchId: full.branchId,
      staffId,
      daysAhead: 7,
    });
    const day = firstFullDay(
      avail.days as { date: string; slots: { startAt: string }[] }[],
    );
    const slot = await tool(tab, 'select_slot', {
      startAt: day.slots.at(nth)!.startAt,
    });
    expect(slot.success).toBe(true);
  }

  const tie = (tab: Tab) =>
    tab.http.post('/patient/bookings/chat-session', {
      conversationId: tab.conversationId,
    });

  /** Signed in, chat tied, slot chosen: where the marketplace is before the patient confirms. */
  async function signedInTab(
    phone: string,
    nth = 0,
    sameLoginAs?: Tab,
  ): Promise<Tab> {
    const tab = await openTab();
    if (sameLoginAs) {
      for (const [k, v] of sameLoginAs.http.jar)
        if (k.startsWith('zb_pat')) tab.http.jar.set(k, v);
    } else {
      expect((await tab.http.signIn(phone)).status).toBe(200);
    }
    await chooseSlot(tab, nth);
    const res = await tie(tab);
    expect(res.status).toBe(200);
    expect(data(res).conversationId).toBe(tab.conversationId);
    return tab;
  }

  // The clinic takes online payment, so an anonymous visitor is also asked for an email; insured
  // visits have nothing to pay online.
  const book = (tab: Tab, fullName: string, id?: string) =>
    tool(
      tab,
      'book_public_appointment',
      { fullName, hasInsurance: true },
      id ? `I am ${fullName}, ID ${id}` : `I am ${fullName}`,
    );

  const inAccount = async (tab: Tab) => {
    const res = await tab.http.get('/patient/appointments?scope=upcoming');
    expect(res.status).toBe(200);
    return JSON.stringify(res.body);
  };

  // ── website ───────────────────────────────────────────────────────────────
  it('WEB-1 signed in: booked with the verified number, which nobody typed and the model never saw', async () => {
    const phone = newPhone();
    const id = newIdNumber();
    const tab = await signedInTab(phone);
    model.setHandler(() => ({ content: 'ok' }));
    await say(tab, 'what do you need from me?');
    expect(JSON.stringify(model.capturedRequests)).not.toContain(
      phone.slice(-9),
    );

    const res = await book(tab, 'Mona Verified', id);
    expect(res.success).toBe(true);
    expect(JSON.stringify(model.capturedRequests)).not.toContain(
      phone.slice(-9),
    );
    const appt = await appointment(res.appointmentId);
    expect(await person(appt.customer)).toMatchObject({
      full_name: 'Mona Verified',
      phone,
      national_id: id,
      tenant: rt.seed.full.tenantId,
    });
    expect(appt.notes ?? '').not.toContain(phone);
    expect(await inAccount(tab)).toContain(res.appointmentId);
  });

  it('WEB-2 the clinic has the patient (ID + same mobile): their record is used however the name is spelled', async () => {
    const { full } = rt.seed;
    const phone = newPhone();
    const id = newIdNumber();
    const existing = await addPatient(full.tenantId, {
      name: 'Khalid Al Harbi',
      phone,
      id,
    });
    const tab = await signedInTab(phone);
    const res = await book(tab, 'خالد الحربي', id);
    expect((await appointment(res.appointmentId)).customer).toBe(existing);
    expect((await person(existing)).full_name).toBe('Khalid Al Harbi');
    expect(await withPhone(full.tenantId, phone)).toHaveLength(1);
    expect(await withId(full.tenantId, id)).toHaveLength(1);
  });

  it('WEB-3 the clinic has the patient by mobile and name, without an ID: the ID is added to that record', async () => {
    const { full } = rt.seed;
    const phone = newPhone();
    const id = newIdNumber(2);
    const existing = await addPatient(full.tenantId, {
      name: 'Lina Noor',
      phone,
    });
    const tab = await signedInTab(phone);
    const res = await book(tab, 'Lina Noor', id);
    expect((await appointment(res.appointmentId)).customer).toBe(existing);
    expect((await person(existing)).national_id).toBe(id);
    expect(await withPhone(full.tenantId, phone)).toHaveLength(1);
  });

  it('WEB-4 legacy: a record an earlier anonymous chat left without a number gets it, and is not duplicated', async () => {
    const { full } = rt.seed;
    const id = newIdNumber();
    const anonymous = await openTab();
    await chooseSlot(anonymous);
    const first = await book(anonymous, 'Huda Returns', id);
    const record = (await appointment(first.appointmentId)).customer;
    expect((await person(record)).phone).toBe(''); // an anonymous visitor has no number to capture

    const phone = newPhone();
    const tab = await signedInTab(phone);
    const second = await book(tab, 'Huda Returns', id);
    expect((await appointment(second.appointmentId)).customer).toBe(record);
    expect((await person(record)).phone).toBe(phone);
    expect(await withId(full.tenantId, id)).toHaveLength(1);
  });

  it('WEB-5 the record carries another number: it is kept, staff get a note, the account is not shown the record', async () => {
    const { full } = rt.seed;
    const id = newIdNumber();
    const theirs = newPhone();
    const mine = newPhone();
    const existing = await addPatient(full.tenantId, {
      name: 'Samir Adel',
      phone: theirs,
      id,
    });
    const tab = await signedInTab(mine);
    const res = await book(tab, 'Samir Adel', id);
    const appt = await appointment(res.appointmentId);
    expect(appt.customer).toBe(existing);
    expect((await person(existing)).phone).toBe(theirs);
    expect(appt.notes).toContain(mine);
    expect(JSON.stringify(res)).not.toContain(theirs);
    expect(await inAccount(tab)).not.toContain(res.appointmentId);
  });

  it('WEB-6 the tie ends with the sign-in: after signing out the chat is anonymous again', async () => {
    const tab = await signedInTab(newPhone());
    expect((await tab.http.post('/patient-auth/logout', {})).status).toBe(204);
    const res = await book(tab, 'After Logout', newIdNumber());
    expect(res.success).toBe(true);
    expect(
      (await person((await appointment(res.appointmentId)).customer)).phone,
    ).toBe('');
  });

  it('WEB-7 nobody can tie a chat without signing in, nor somebody else’s chat, nor without CSRF', async () => {
    const anonymous = await openTab();
    await chooseSlot(anonymous);
    expect((await tie(anonymous)).status).toBe(401);

    const other = await openTab();
    await other.http.signIn(newPhone());
    const body = { conversationId: anonymous.conversationId };
    const res = await other.http.post('/patient/bookings/chat-session', body);
    if (res.status === 200)
      expect(data(res).conversationId).not.toBe(anonymous.conversationId);
    const row = await one(`SELECT session FROM ai_conversations WHERE id=$1`, [
      anonymous.conversationId,
    ]);
    expect(row.session.signedInPatient ?? null).toBeNull();

    const noCsrf = await other.http.post(
      '/patient/bookings/chat-session',
      {},
      { csrf: false },
    );
    expect(noCsrf.status).toBe(403);
  });

  it('WEB-8 neither the account tie nor the ID ever reaches the browser', async () => {
    const tab = await signedInTab(newPhone());
    model.setHandler(() => ({ content: 'ok' }));
    const id = newIdNumber();
    const turn = await say(tab, `my ID is ${id}`);
    const state = await tab.http.post('/public/booking/session', {
      conversationId: tab.conversationId,
    });
    const selection = await tab.http.get('/public/booking/selection');
    expect([state.status, selection.status]).toEqual([200, 200]);
    const visible = JSON.stringify([turn.raw, state.body, selection.body]);
    expect(visible).not.toMatch(/signedInPatient|patientIdentity/);
    expect(visible).not.toContain(id);
  });

  it('WEB-9 “verify to confirm” on: anonymous chats are handed over, a signed-in patient is booked', async () => {
    process.env[FLAG] = 'true';
    const anonymous = await openTab();
    await chooseSlot(anonymous);
    expect(await book(anonymous, 'Not Signed In', newIdNumber())).toMatchObject(
      {
        success: false,
        outcome: 'VERIFY_TO_CONFIRM',
      },
    );
    const phone = newPhone();
    const tab = await signedInTab(phone);
    const res = await book(tab, 'Signed In', newIdNumber());
    expect(res.success).toBe(true);
    expect(
      (await person((await appointment(res.appointmentId)).customer)).phone,
    ).toBe(phone);
  });

  it('WEB-10 missing data: without an ID only the ID is asked for, and nothing is booked', async () => {
    const tab = await signedInTab(newPhone());
    const res = await book(tab, 'No Id Yet');
    expect(res).toMatchObject({
      success: false,
      errorCode: 'IDENTITY_REQUIRED',
    });
    expect(res.appointmentId).toBeUndefined();
  });

  it('DUP-1 one signed-in patient confirming in two chats at once: two visits on ONE record', async () => {
    const { full } = rt.seed;
    const phone = newPhone();
    const id = newIdNumber();
    const a = await signedInTab(phone, 0);
    const b = await signedInTab(phone, -1, a);
    const args = { fullName: 'Race Person', hasInsurance: false };
    model.setHandler((req) =>
      resultOf(req, 'book_public_appointment')
        ? { content: 'ok' }
        : { toolCalls: [call('book_public_appointment', args)] },
    );
    await Promise.all([say(a, `ID ${id}`), say(b, `ID ${id}`)]);
    const records = await withPhone(full.tenantId, phone);
    expect(records).toHaveLength(1);
    expect(await withId(full.tenantId, id)).toHaveLength(1);
    const visits = await one(
      `SELECT count(*)::int c FROM appointments WHERE "customerId"=$1`,
      [records[0].id],
    );
    expect(visits.c).toBe(2);
  });

  // ── WhatsApp ──────────────────────────────────────────────────────────────
  /** Three messages, as a patient sends them: what they want; the time and their ID; "yes". */
  async function bookOnWhatsapp(
    phone: string,
    id: string | null,
    name?: string,
  ) {
    const { full } = rt.seed;
    const waId = phone.replace('+', '');
    const seen: AiCompletionRequest[] = [];
    const run = (text: string, plan: ReactiveHandler) => {
      model.setHandler((req, i) => {
        seen.push(req);
        return plan(req, i);
      });
      return whatsappTurn(rt, full.tenantId, waId, text);
    };
    const use = (tool: string, args: Record<string, unknown> = {}) => ({
      toolCalls: [call(tool, args)],
    });

    await run('a cleaning with Dr Omar please', (req) => {
      if (!resultOf(req, 'booking_get_options'))
        return use('booking_get_options');
      if (!resultOf(req, 'booking_select_branch'))
        return use('booking_select_branch', { branchId: full.branchId });
      const service = resultOf(req, 'booking_select_service');
      if (!service)
        return use('booking_select_service', {
          serviceId: full.serviceIds.cleaning,
        });
      if (!resultOf(req, 'booking_select_doctor'))
        return use('booking_select_doctor', {
          staffId: optionIn(service.next, 'Omar'),
        });
      return { content: 'Which time?' };
    });
    if (name) {
      await q(
        `UPDATE customers SET full_name=$3 WHERE "tenantId"=$1 AND phone=$2`,
        [full.tenantId, phone, name],
      );
    }
    await run(id ? `the first one, my ID is ${id}` : 'the first one', (req) => {
      const options = resultOf(req, 'booking_get_options');
      if (!options) return use('booking_get_options');
      if (!resultOf(req, 'booking_select_slot')) {
        const day = firstFullDay(
          options.days as { date: string; slots: { startAt: string }[] }[],
        );
        return use('booking_select_slot', { startAt: day.slots[0].startAt });
      }
      if (!resultOf(req, 'booking_set_insurance'))
        return use('booking_set_insurance', { hasInsurance: false });
      return { content: 'Shall I book it?' };
    });
    const review = lastToolResult(
      model.capturedRequests,
      'booking_set_insurance',
    );
    await run('yes', (req) =>
      resultOf(req, 'booking_confirm')
        ? { content: 'done' }
        : use('booking_confirm'),
    );
    const confirmed = lastToolResult(model.capturedRequests, 'booking_confirm');
    const contact = await one(
      `SELECT "customerId" AS customer FROM whatsapp_contacts WHERE "tenantId"=$1 AND wa_id=$2`,
      [full.tenantId, waId],
    );
    const booked = confirmed?.success
      ? await one(
          `SELECT id, "customerId" AS customer, notes FROM appointments
            WHERE "tenantId"=$1 AND source='WHATSAPP_BOT' ORDER BY created_at DESC LIMIT 1`,
          [full.tenantId],
        )
      : undefined;
    return { review, confirmed, contact, booked, sent: JSON.stringify(seen) };
  }

  it('WA-1 a new patient: the number they write from is their number; only the ID is asked for', async () => {
    const { full } = rt.seed;
    const phone = newPhone();
    const id = newIdNumber();
    const r = await bookOnWhatsapp(phone, id);
    expect(r.confirmed.success).toBe(true);
    expect(await person(r.booked.customer)).toMatchObject({
      phone,
      national_id: id,
      tenant: full.tenantId,
    });
    expect(await withPhone(full.tenantId, phone)).toHaveLength(1);
    expect(r.booked.notes).toBeNull();
    expect(r.sent).not.toContain(id);
  });

  it('WA-2 the clinic has this patient (same mobile): one record, the ID is added to it', async () => {
    const { full } = rt.seed;
    const phone = newPhone();
    const id = newIdNumber();
    const existing = await addPatient(full.tenantId, {
      name: 'Reem Saleh',
      phone,
    });
    const r = await bookOnWhatsapp(phone, id);
    expect(r.booked.customer).toBe(existing);
    expect((await person(existing)).national_id).toBe(id);
    expect(await withPhone(full.tenantId, phone)).toHaveLength(1);
  });

  it('WA-3 legacy: the file holds the number as 05…: matched on ID and mobile, the chat moves to it, and the ID is not asked again', async () => {
    const { full } = rt.seed;
    const phone = newPhone();
    const id = newIdNumber();
    const existing = await addPatient(full.tenantId, {
      name: 'Old Format',
      phone: `0${phone.slice(4)}`,
      id,
    });
    const r = await bookOnWhatsapp(phone, id);
    expect(r.booked.customer).toBe(existing);
    expect(r.contact.customer).toBe(existing);
    expect(r.booked.notes).toBeNull();
    expect(await withId(full.tenantId, id)).toHaveLength(1);

    const again = await bookOnWhatsapp(phone, null);
    expect(again.confirmed.success).toBe(true);
    expect(again.booked.customer).toBe(existing);
  });

  it('WA-4 a known patient on a new number (ID + name): booked on their record, staff see the number, the chat gets no access to it', async () => {
    const { full } = rt.seed;
    const known = newPhone();
    const fresh = newPhone();
    const id = newIdNumber();
    const existing = await addPatient(full.tenantId, {
      name: 'Tariq Mansour',
      phone: known,
      id,
    });
    const r = await bookOnWhatsapp(fresh, id, 'Tariq Mansour');
    expect(r.booked.customer).toBe(existing);
    expect(r.booked.notes).toContain(fresh);
    expect((await person(existing)).phone).toBe(known);
    expect(r.contact.customer).not.toBe(existing);
    expect(r.sent).not.toContain(known.slice(-9));
  });

  it('WA-5 somebody else’s ID (other number, other name): that record is untouched and staff are told', async () => {
    const { full } = rt.seed;
    const id = newIdNumber();
    const victim = await addPatient(full.tenantId, {
      name: 'Private Person',
      phone: newPhone(),
      id,
    });
    const before = await person(victim);
    const r = await bookOnWhatsapp(newPhone(), id, 'Curious Stranger');
    expect(r.confirmed.success).toBe(true);
    expect(r.booked.customer).not.toBe(victim);
    expect(r.booked.notes).toMatch(/not saved/);
    expect(await person(victim)).toEqual(before);
    expect(JSON.stringify(r.confirmed) + r.sent).not.toContain(
      'Private Person',
    );
    expect(await withId(full.tenantId, id)).toHaveLength(1);
  });

  it('WA-6 without an ID nothing is booked, and only the ID is asked for', async () => {
    const r = await bookOnWhatsapp(newPhone(), null);
    expect(r.review.next.step).toBe('IDENTITY');
    expect(r.review.next.guidance).toContain('National ID or Iqama');
    expect(r.confirmed.success).toBe(false);
  });

  it('WA-7 tenant isolation: the same person in another clinic is another record, untouched', async () => {
    const { full, b } = rt.seed;
    const phone = newPhone();
    const id = newIdNumber();
    const other = await addPatient(b.tenantId, {
      name: 'Two Clinics',
      phone,
      id,
    });
    const before = await person(other);
    const r = await bookOnWhatsapp(phone, id);
    expect(r.booked.customer).not.toBe(other);
    expect((await person(r.booked.customer)).tenant).toBe(full.tenantId);
    expect(await person(other)).toEqual(before);
  });

  it('WA-8 a family sharing one number: another member’s ID does not move the chat or touch the first member', async () => {
    const { full } = rt.seed;
    const phone = newPhone();
    const mother = newIdNumber();
    const first = await bookOnWhatsapp(phone, mother);
    const before = await person(first.booked.customer);
    const second = await bookOnWhatsapp(phone, newIdNumber());
    expect(second.confirmed.success).toBe(true);
    expect(second.contact.customer).toBe(first.booked.customer);
    expect(await person(first.booked.customer)).toEqual(before);
    expect(await withId(full.tenantId, mother)).toHaveLength(1);
  });

  it('DUP-2 across channels: WhatsApp first, then the website with the same number → the same record', async () => {
    const { full } = rt.seed;
    const phone = newPhone();
    const id = newIdNumber();
    const wa = await bookOnWhatsapp(phone, id);
    const tab = await signedInTab(phone);
    const web = await book(tab, 'Any Spelling', id);
    expect((await appointment(web.appointmentId)).customer).toBe(
      wa.booked.customer,
    );
    expect(await withPhone(full.tenantId, phone)).toHaveLength(1);
  });

  // ── the file number ───────────────────────────────────────────────────────
  describe('ASK a model that asks for the file number anyway', () => {
    const cases: [string, string, RegExp][] = [
      [
        'English',
        'Please send your full name. What is your patient file number?',
        /file number/i,
      ],
      [
        'Arabic',
        'للحجز أرسل اسمك الكامل. ما هو رقم الملف الخاص بك؟',
        /رقم\s*(ال)?ملف/,
      ],
    ];

    it.each(cases)(
      'website, %s: never shown, streamed or stored',
      async (_l, text, forbidden) => {
        const tab = await openTab();
        model.setHandler(() => ({ content: text }));
        const r = await say(tab, 'I want to book');
        expect(r.reply.length).toBeGreaterThan(0);
        expect(JSON.stringify(r.raw)).not.toMatch(forbidden);
        const stored = await q(
          `SELECT to_jsonb(m) AS m FROM ai_messages m WHERE to_jsonb(m)::text LIKE '%' || $1 || '%'`,
          [tab.conversationId],
        );
        expect(stored.length).toBeGreaterThan(0);
        expect(JSON.stringify(stored)).not.toMatch(forbidden);
      },
    );

    it.each(cases)('WhatsApp, %s: never sent', async (_l, text, forbidden) => {
      model.setHandler(() => ({ content: text }));
      const from = newPhone().slice(1);
      const r = await whatsappTurn(
        rt,
        rt.seed.full.tenantId,
        from,
        'I want to book',
      );
      expect(r.replies.join(' ').length).toBeGreaterThan(0);
      expect(r.replies.join(' ')).not.toMatch(forbidden);
    });

    it('what the model is told: ask for the ID, never for a file number', async () => {
      const tab = await signedInTab(newPhone());
      model.setHandler(() => ({ content: 'ok' }));
      await say(tab, 'hello');
      const sent = JSON.stringify(model.capturedRequests);
      expect(sent).toContain('National ID or Iqama');
      for (const m of sent.matchAll(/.{0,90}file number/gis)) {
        expect(m[0]).toMatch(/never|not |no /i);
      }
    });
  });

  // ── clinic registration numbers ───────────────────────────────────────────
  it('REG-1 absent → null; the Profile CR is the fallback; the Tax Profile wins; a change shows at once; per clinic', async () => {
    const { full, b } = rt.seed;
    const actor = Object.values(full.doctorUserIds)[0];
    const http = new PatientClient(rt.harness.app.getHttpServer());
    const shown = async (slug: string) => {
      const res = await http.get(
        `/public/discovery/marketplace/clinics/${slug}`,
      );
      expect(res.status).toBe(200);
      const { commercialRegistrationNumber: cr, taxNumber: vat } =
        data(res).clinic;
      return { cr, vat };
    };
    const save = (dto: Record<string, unknown>) =>
      rt.harness.app
        .get(TaxProfileService)
        .update(full.tenantId, dto as never, actor);
    const setProfileCr = (cr: string | null) =>
      q(`UPDATE tenants SET commercial_registration_number=$2 WHERE id=$1`, [
        full.tenantId,
        cr,
      ]);

    await setProfileCr(null);
    expect(await shown(full.slug)).toEqual({ cr: null, vat: null });
    await setProfileCr('1010000001');
    expect(await shown(full.slug)).toEqual({ cr: '1010000001', vat: null });
    // not VAT-registered: the CR shows, no tax number does
    await save({ vatRegistered: false, crNumber: '1010000002' });
    expect(await shown(full.slug)).toEqual({ cr: '1010000002', vat: null });
    await save({
      vatRegistered: true,
      vatNumber: '300000000000003',
      vatEffectiveFrom: '2026-01-01',
      legalNameAr: 'عيادة',
      crNumber: '1010000003',
      buildingNumber: '1234',
      street: 'شارع',
      district: 'حي',
      city: 'الرياض',
      postalCode: '12345',
    });
    expect(await shown(full.slug)).toEqual({
      cr: '1010000003',
      vat: '300000000000003',
    });
    expect(await shown(b.slug)).toEqual({ cr: null, vat: null });
    await save({ vatRegistered: false });
    expect(await shown(full.slug)).toEqual({ cr: '1010000001', vat: null });
  });
});
