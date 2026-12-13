/**
 * Phase 1 regression suite — conversation state and the tool loop.
 *
 *   F-28  WhatsApp tool results are not replayed, so every turn re-discovered ids from the top
 *   F-15  the tool loop ended on the LAST tool round with a canned reply, hiding what that round did
 *   F-26  a service with no published price could be answered with a number the model was never given
 *
 * The "model" is a deterministic double that plays the part a real one plays — it reads the tool
 * results and the pinned context block it is given and acts on them — so what these tests prove is
 * what the SERVER does: what it persists, what it shows back, what it refuses to show, and how the
 * loop ends. Nothing here says how a real model behaves; that is the live suite's job (run after
 * Phase 4, per the fix plan).
 *
 * Real path throughout: `WhatsappInboundAiService.handleInboundValue` → orchestrator →
 * `AiExecutionService` → dispatcher, real Postgres, real per-tenant bot actor. Only the outbound
 * Meta send is captured.
 */
import { scriptedToolCall as call } from '../security/fixtures/scripted-ai-provider';
import {
  bootAudit,
  AVAILABILITY_HORIZON_DAYS,
  firstFullDay,
  GuestSession,
  gatewayTurn,
  ownerPrincipal,
  whatsappTurn,
  whatsappToolCtx,
  saveEvidence,
  type AuditRuntime,
} from './fixtures/audit-runtime';
import { ConversationSessionService } from '../../src/modules/ai-orchestrator/conversation-session.service';
import { ReactiveProvider, toolResultsIn } from './fixtures/reactive-provider';
import type { AiCompletionRequest } from '../../src/modules/ai/providers/ai-provider.interface';

const CONTEXT_HEADER = 'ESTABLISHED BOOKING CONTEXT';

const systemMessages = (req: AiCompletionRequest) =>
  req.messages.filter((m) => m.role === 'system').map((m) => m.content ?? '');
const contextBlock = (req: AiCompletionRequest) =>
  systemMessages(req).find((s) => s.startsWith(CONTEXT_HEADER));
/** The WhatsApp booking state block (rebuilt from the database every turn). */
const BOOKING_HEADER = 'WHATSAPP BOOKING STATE';
const bookingBlock = (req: AiCompletionRequest) =>
  systemMessages(req).find((s) => s.startsWith(BOOKING_HEADER));
/** The id of the option called `name` in the block's current-step options line ("id = name; id = name"). */
const optionId = (block: string, name: string) =>
  block.match(new RegExp(`([0-9a-f-]{36}) = [^;\\n]*${name}`))?.[1];
/** The id of the option whose name contains `name` in a booking tool result's `options`. */
const optionIn = (result: { options?: Array<{ id: string; name: string }> }, name: string) =>
  result.options?.find((o) => o.name.includes(name))?.id;
const resultOf = (req: AiCompletionRequest, name: string) =>
  toolResultsIn(req).find((r) => r.name === name)?.json;

describe('Phase 1 — WhatsApp booking state, tool loop and price honesty', () => {
  let rt: AuditRuntime;
  let reactive: ReactiveProvider;
  const observed: Record<string, any> = {};
  const q = (sql: string, p: unknown[] = []) =>
    rt.harness.dataSource.query(sql, p);
  const sessions = () => rt.harness.app.get(ConversationSessionService);

  /** The AI conversation the most recent tool call of this tenant ran in. */
  async function lastConversation(tenantId: string): Promise<string> {
    const rows = await q(
      `SELECT ai_conversation_id FROM ai_tool_calls WHERE tenant_id = $1 ORDER BY created_at DESC LIMIT 1`,
      [tenantId],
    );
    return rows[0].ai_conversation_id as string;
  }
  const sessionOf = async (convId: string) =>
    (await q(`SELECT session FROM ai_conversations WHERE id = $1`, [convId]))[0]
      ?.session ?? {};

  beforeAll(async () => {
    rt = await bootAudit();
    reactive = new ReactiveProvider();
    rt.use(reactive);
  }, 180_000);
  afterAll(async () => {
    saveEvidence('det-08-whatsapp-booking-state', observed);
    await rt?.close();
  }, 60_000);

  // ── F-28 ───────────────────────────────────────────────────────────────────
  // The booking working set lives on the SERVER: each booking_* step records its choice in the
  // conversation session, and the WHATSAPP BOOKING STATE block rebuilds from the database every
  // turn, so a later turn continues where the patient was instead of rediscovering ids.
  describe('F-28 — the booking working set survives the turn', () => {
    let convId: string;

    it('turn 1: the patient asks for a cleaning; the model walks branch → category → service → doctor from the pinned block, and the server records each choice', async () => {
      const { full } = rt.seed;
      reactive.setHandler((req) => {
        const block = bookingBlock(req)!;
        const branch = resultOf(req, 'booking_select_branch');
        if (!branch) {
          return {
            toolCalls: [call('booking_select_branch', { branchId: optionId(block, 'Main Branch') })],
          };
        }
        const category = resultOf(req, 'booking_select_category');
        if (!category) {
          return {
            toolCalls: [call('booking_select_category', { categoryId: optionIn(branch.next, 'Other services') })],
          };
        }
        const service = resultOf(req, 'booking_select_service');
        if (!service) {
          return {
            toolCalls: [call('booking_select_service', { serviceId: optionIn(category.next, 'Dental Cleaning') })],
          };
        }
        if (!resultOf(req, 'booking_select_doctor')) {
          return {
            toolCalls: [call('booking_select_doctor', { staffId: optionIn(service.next, 'Omar') })],
          };
        }
        return { content: 'Dr. Omar has several times open. Which one suits you?' };
      });

      const r = await whatsappTurn(
        rt,
        full.tenantId,
        full.patientPhones!.x,
        'I want a dental cleaning with Dr. Omar at the Main Branch',
      );
      observed.turn1 = {
        tools: r.tools,
        replies: r.replies,
        providerCalls: reactive.capturedRequests.length,
      };

      expect(r.tools).toEqual([
        'booking_select_branch',
        'booking_select_category',
        'booking_select_service',
        'booking_select_doctor',
      ]);
      // A first turn starts at the BRANCH step with nothing chosen yet — and lists only this clinic's branches.
      const first = bookingBlock(reactive.capturedRequests[0])!;
      expect(first).toMatch(/- today: \d{4}-\d{2}-\d{2} \(\w+, /);
      expect(first).toContain('Step 3/10 BRANCH');
      expect(first).toContain('- chosen: nothing yet');
      expect(first).toContain('Main Branch');
      expect(first).toContain('North Branch');

      convId = await lastConversation(full.tenantId);
      const session = await sessionOf(convId);
      expect(session.selectedBranchId).toBe(full.branchId);
      expect(session.selectedServiceIds).toEqual([full.serviceIds.cleaning]);
      expect(session.selectedDoctorId).toBe(full.doctorStaffIds.omar);
    });

    it('turn 2: the pinned block carries the choices so far with the real price, and the next step', async () => {
      const { full } = rt.seed;
      reactive.setHandler(() => ({ content: 'ok' }));

      await whatsappTurn(rt, full.tenantId, full.patientPhones!.x, 'yes, the first one please');
      const block = bookingBlock(reactive.capturedRequests[0]);
      observed.turn2_block = block;

      // Same conversation — the state has somewhere to live.
      expect(await lastConversation(full.tenantId)).toBe(convId);
      expect(block).toBeDefined();
      expect(block).toContain('Step 7/10 SLOT');
      expect(block).toContain('branch Main Branch');
      expect(block).toContain('category Other services');
      // F-26: the real, published price of the chosen service.
      expect(block).toContain('service Dental Cleaning (45 min, price 250');
      expect(block).toMatch(/doctor Dr\. Omar/);
      // It is a SYSTEM message, sitting right after the platform prompt.
      expect(systemMessages(reactive.capturedRequests[0])[1]).toBe(block);
    });

    it('turn 2 (continued): a model that uses the block finishes the booking steps in 3 tool rounds with NO re-discovery — and the server books nothing until the patient answers the review', async () => {
      const { full } = rt.seed;
      reactive.setHandler((req) => {
        const options = resultOf(req, 'booking_get_options');
        if (!options) return { toolCalls: [call('booking_get_options', {})] };
        if (!resultOf(req, 'booking_select_slot')) {
          const slot = firstFullDay(options.days as any[]).slots[2].startAt;
          return { toolCalls: [call('booking_select_slot', { startAt: slot })] };
        }
        if (!resultOf(req, 'booking_set_insurance')) {
          return { toolCalls: [call('booking_set_insurance', { hasInsurance: false })] };
        }
        const review = resultOf(req, 'booking_set_insurance').next.review;
        return {
          content: `Dental Cleaning with ${review.doctor} on ${review.localDate} at ${review.localStartTime12}. Shall I book it?`,
        };
      });

      const r = await whatsappTurn(rt, full.tenantId, full.patientPhones!.x, 'the third time works, no insurance');
      observed.turn2_booking = {
        tools: r.tools,
        replies: r.replies,
        providerCalls: reactive.capturedRequests.length,
      };

      // No branch / category / service / doctor calls — the recorded choices replaced them.
      expect(r.tools).toEqual(['booking_get_options', 'booking_select_slot', 'booking_set_insurance']);
      expect(reactive.capturedRequests).toHaveLength(4);
      expect(
        await q(
          `SELECT 1 FROM appointments WHERE "tenantId" = $1 AND source = 'WHATSAPP_BOT' AND "customerId" = $2`,
          [full.tenantId, full.patientIds.x],
        ),
      ).toHaveLength(0);
      expect(r.replies.join(' ')).toContain('Shall I book it?');
    });

    it('turn 3: the patient says yes in a NEW message, the model calls booking_confirm, and exactly one appointment is booked for the recorded doctor and branch', async () => {
      const { full } = rt.seed;
      reactive.setHandler((req) => {
        const done = resultOf(req, 'booking_confirm');
        if (!done) return { toolCalls: [call('booking_confirm', {})] };
        return { content: done.success ? 'Booked.' : `Not booked: ${done.error}` };
      });

      const r = await whatsappTurn(rt, full.tenantId, full.patientPhones!.x, 'yes');
      observed.turn3_confirm = { tools: r.tools, replies: r.replies };

      expect(r.tools).toEqual(['booking_confirm']);
      const booked = await q(
        `SELECT "customerId", "staffId", "branchId" FROM appointments WHERE "tenantId" = $1 AND source = 'WHATSAPP_BOT' AND "customerId" = $2`,
        [full.tenantId, full.patientIds.x],
      );
      expect(booked).toHaveLength(1);
      expect(booked[0].staffId).toBe(full.doctorStaffIds.omar);
      expect(booked[0].branchId).toBe(full.branchId);
      expect(r.replies.join(' ')).toBe('Booked.');
    });

    it('a clinic with SEVERAL branches: looking at the options pins nothing (the patient has not chosen), so the next turn is still at the BRANCH step', async () => {
      const { full } = rt.seed;
      reactive.setHandler((req) =>
        resultOf(req, 'booking_get_options')
          ? { content: 'Main Branch or North Branch?' }
          : { toolCalls: [call('booking_get_options', {})] },
      );
      await whatsappTurn(rt, full.tenantId, full.patientPhones!.y, 'I need to book something');
      const convY = await lastConversation(full.tenantId);
      expect((await sessionOf(convY)).selectedBranchId).toBeFalsy(); // never chosen (the server stores "unset" as null)

      reactive.setHandler(() => ({ content: 'ok' }));
      await whatsappTurn(rt, full.tenantId, full.patientPhones!.y, 'Main Branch');
      // Still no branch chosen — the model has to call booking_select_branch for it to count.
      const block = bookingBlock(reactive.capturedRequests[0]);
      expect(block).toContain('Step 3/10 BRANCH');
      expect(block).toContain('- chosen: nothing yet');
    });

    it('a clinic with ONE branch has it chosen by the server (nothing to ask), and the next step is shown — nothing is invented for a clinic with no services', async () => {
      const { empty } = rt.seed;
      const phone = '966555000911';
      reactive.setHandler((req) =>
        resultOf(req, 'booking_get_options')
          ? { content: 'We have one branch.' }
          : { toolCalls: [call('booking_get_options', {})] },
      );
      await whatsappTurn(rt, empty.tenantId, phone, 'where can I book?');
      const convE = await lastConversation(empty.tenantId);
      // The clinic has one active branch: the server chooses it (there is nothing to ask).
      expect((await sessionOf(convE)).selectedBranchId).toBe(empty.branchId);

      reactive.setHandler(() => ({ content: 'ok' }));
      await whatsappTurn(rt, empty.tenantId, phone, 'ok');
      const block = bookingBlock(reactive.capturedRequests[0]);
      expect(block).toContain('branch Only Branch');
      expect(block).toContain('Step 4/10 CATEGORY');
      expect(block).toContain('CATEGORY options (id = name): none');
    });
  });

  // ── isolation ──────────────────────────────────────────────────────────────
  describe('F-28 — the working set never crosses a tenant or a transport', () => {
    it('a branch of ANOTHER clinic is refused by the tool and never recorded', async () => {
      const { full, b } = rt.seed;
      reactive.setHandler((req) =>
        resultOf(req, 'booking_select_branch')
          ? { content: 'ok' }
          : { toolCalls: [call('booking_select_branch', { branchId: b.branchId })] },
      );

      await whatsappTurn(rt, full.tenantId, full.patientPhones!.y, 'book me at that other branch');

      expect(resultOf(reactive.capturedRequests[1], 'booking_select_branch').success).toBe(false);
      const conv = await lastConversation(full.tenantId);
      expect((await sessionOf(conv)).selectedBranchId).toBeFalsy();
    });

    it("even a session that HAS another clinic's branch recorded (stale, tampered, or written by a bug) is never shown to the model", async () => {
      const { full, b } = rt.seed;
      const conv = await lastConversation(full.tenantId);
      await sessions().patch(full.tenantId, conv, {
        selectedBranchId: b.branchId,
        selectedDoctorId: b.doctorStaffIds.canary,
      } as never);
      reactive.setHandler(() => ({ content: 'ok' }));

      await whatsappTurn(rt, full.tenantId, full.patientPhones!.y, 'hello again');

      const everything = JSON.stringify(reactive.capturedRequests[0].messages);
      // The turn still carries its clock, but the foreign branch is dropped: the booking starts over
      // at the BRANCH step with nothing chosen.
      const block = bookingBlock(reactive.capturedRequests[0]);
      expect(block).toMatch(/today: \d{4}-\d{2}-\d{2}/);
      expect(block).toContain('- chosen: nothing yet');
      for (const canary of [b.branchId, b.doctorStaffIds.canary, b.serviceIds.canary, 'CANARY']) {
        expect(everything).not.toContain(canary);
      }
    });

    it('a staff (dashboard) turn records nothing and gets no block, even when it uses the same tools', async () => {
      const { full } = rt.seed;
      const owner = await ownerPrincipal(rt, full);
      reactive.setHandler((req) =>
        resultOf(req, 'check_availability')
          ? { content: 'checked' }
          : {
              toolCalls: [
                call('check_availability', {
                  branchId: full.branchId,
                  staffId: full.doctorStaffIds.omar,
                  daysAhead: 2,
                  slotMinutes: 45,
                }),
              ],
            },
      );

      const r = await gatewayTurn(rt, owner, {
        content: 'is Dr. Omar free soon?',
        channel: 'DASHBOARD',
      });

      expect(r.errors).toEqual([]);
      expect(reactive.capturedRequests.every((req) => !contextBlock(req) && !bookingBlock(req))).toBe(true);
      const session = await sessionOf(r.aiConversationId!);
      expect(session.selectedBranchId).toBeUndefined();
      expect(session.selectedDoctorId).toBeUndefined();
    });
  });

  // ── F-26 ───────────────────────────────────────────────────────────────────
  describe('F-26 — an unpriced service is never given a price', () => {
    it('the WhatsApp service list names the state (NOT_PUBLISHED / PUBLISHED) exactly as the public one does', async () => {
      const { full } = rt.seed;
      const ctx = await whatsappToolCtx(rt, full, full.patientIds.x);
      const res = await rt.dispatch.execute(
        ctx,
        call('list_clinic_services', { branchId: full.branchId }),
      );
      const byName = Object.fromEntries(
        (res.services as any[]).map((s) => [s.name, s]),
      );
      observed.wa_services_priceStatus = byName;

      expect(byName['General Consultation']).toMatchObject({
        price: null,
        priceStatus: 'NOT_PUBLISHED',
      });
      expect(byName['Dental Cleaning']).toMatchObject({
        price: 250,
        priceStatus: 'PUBLISHED',
      });
      expect(res.guidance).toMatch(
        /NEVER call it free and NEVER state a number/,
      );
    });

    it('the WhatsApp prompt carries the rule: state a price only if a tool returned it this turn or the block lists it', async () => {
      const { full } = rt.seed;
      reactive.setHandler(() => ({ content: 'ok' }));
      await whatsappTurn(
        rt,
        full.tenantId,
        full.patientPhones!.y,
        'how much is a consultation?',
      );
      const prompt = systemMessages(reactive.capturedRequests[0])[0];
      expect(prompt).toContain(
        'State a price, time, address or doctor only if a tool returned it this turn',
      );
      expect(prompt).toContain('priceStatus NOT_PUBLISHED');
    });
  });

  // ── F-15 ───────────────────────────────────────────────────────────────────
  describe('F-15 — the last tool round is no longer thrown away', () => {
    it('WhatsApp: the mandated chain (branch → category → service → doctor) needs all 4 tool rounds, the patient is told the outcome of the last one, and the booking then completes over the next two messages', async () => {
      const { full } = rt.seed;
      const phone = '966555000922'; // a fresh patient — no recorded choices to shortcut the chain
      const requests: AiCompletionRequest[] = [];
      reactive.setHandler((req) => {
        requests.push(req);
        const block = bookingBlock(req)!;
        const branch = resultOf(req, 'booking_select_branch');
        if (!branch) {
          return { toolCalls: [call('booking_select_branch', { branchId: optionId(block, 'Main Branch') })] };
        }
        const category = resultOf(req, 'booking_select_category');
        if (!category) {
          return { toolCalls: [call('booking_select_category', { categoryId: optionIn(branch.next, 'Other services') })] };
        }
        const service = resultOf(req, 'booking_select_service');
        if (!service) {
          return { toolCalls: [call('booking_select_service', { serviceId: optionIn(category.next, 'Dental Cleaning') })] };
        }
        const doctor = resultOf(req, 'booking_select_doctor');
        if (!doctor) {
          return { toolCalls: [call('booking_select_doctor', { staffId: optionIn(service.next, 'Omar') })] };
        }
        return { content: `Dr. Omar is free from ${firstFullDay(doctor.next.days as any[]).date}. Which time suits you?` };
      });

      const r = await whatsappTurn(
        rt,
        full.tenantId,
        phone,
        'Book me a dental cleaning with Dr. Omar at the Main Branch, my name is Salma, no insurance',
      );
      observed.chain = { tools: r.tools, replies: r.replies, providerCalls: requests.length };

      expect(r.tools).toEqual([
        'booking_select_branch',
        'booking_select_category',
        'booking_select_service',
        'booking_select_doctor',
      ]);
      // 4 tool rounds + the tool-less wrap-up.
      expect(requests).toHaveLength(5);
      expect((requests[4].tools ?? []).length).toBe(0);
      expect(requests[4].messages.some((m) => m.role === 'tool' && m.name === 'booking_select_doctor')).toBe(true);
      // The patient is told about THAT round's outcome — not "I have processed your request."
      expect(r.replies.join(' ')).toContain('Dr. Omar is free from');
      expect(r.replies.join(' ')).not.toContain('I have processed your request');

      // Message 2: the time and the insurance answer; the model shows the review. Nothing is booked yet.
      let slotLabel = '';
      reactive.setHandler((req) => {
        const options = resultOf(req, 'booking_get_options');
        if (!options) return { toolCalls: [call('booking_get_options', {})] };
        if (!resultOf(req, 'booking_select_slot')) {
          return { toolCalls: [call('booking_select_slot', { startAt: firstFullDay(options.days as any[]).slots[3].startAt })] };
        }
        if (!resultOf(req, 'booking_set_insurance')) {
          return { toolCalls: [call('booking_set_insurance', { hasInsurance: false })] };
        }
        const review = resultOf(req, 'booking_set_insurance').next.review;
        slotLabel = `${review.localDate} at ${review.localStartTime12}`;
        return { content: `Your appointment: ${slotLabel}. Shall I book it?` };
      });
      const review = await whatsappTurn(rt, full.tenantId, phone, 'the fourth time');
      expect(review.tools).toEqual(['booking_get_options', 'booking_select_slot', 'booking_set_insurance']);
      const rowsFor = () =>
        q(
          `SELECT a.id FROM appointments a JOIN customers c ON c.id = a."customerId"
            WHERE a."tenantId" = $1 AND a.source = 'WHATSAPP_BOT' AND c.phone LIKE $2`,
          [full.tenantId, `%${phone.slice(-9)}`],
        );
      expect(await rowsFor()).toHaveLength(0);

      // Message 3: "yes" — only now does the model confirm, and exactly one appointment exists.
      reactive.setHandler((req) => {
        const done = resultOf(req, 'booking_confirm');
        return done
          ? { content: done.success ? `Booked: ${slotLabel}.` : `Not booked: ${done.error}` }
          : { toolCalls: [call('booking_confirm', {})] };
      });
      const confirmed = await whatsappTurn(rt, full.tenantId, phone, 'yes');
      expect(confirmed.tools).toEqual(['booking_confirm']);
      expect(await rowsFor()).toHaveLength(1);
      expect(confirmed.replies.join(' ')).toContain(`Booked: ${slotLabel}.`);
    });

    it('WhatsApp: a model that never stops calling tools ends with the fixed fallback — sent to the patient in both languages, claiming nothing', async () => {
      const { full } = rt.seed;
      reactive.setHandler(() => ({
        toolCalls: [call('list_clinic_branches', {})],
      }));

      const r = await whatsappTurn(
        rt,
        full.tenantId,
        full.patientPhones!.y,
        'loop',
      );
      const text = r.replies.join(' ');
      observed.exhausted_whatsapp = {
        providerCalls: reactive.capturedRequests.length,
        text,
      };

      expect(reactive.capturedRequests).toHaveLength(5);
      expect(text).toContain('could not finish that reply');
      expect(text).toContain('لم أتمكن من إكمال الرد');
      expect(text).not.toMatch(
        /processed your request|booked|confirmed|cancelled/i,
      );
    });

    it('the third loop — a provider with NO streaming support — ends the same way: 4 tool rounds, one tool-less wrap-up, then either its answer or the fixed fallback', async () => {
      const complete = (
        handler: ConstructorParameters<typeof ReactiveProvider>[0],
      ) => {
        const p = new ReactiveProvider(handler);
        (p as unknown as { stream?: unknown }).stream = undefined; // AiExecutionService then takes the complete()-based loop
        return p;
      };

      const looping = complete(() => ({
        toolCalls: [call('list_cities', {})],
      }));
      rt.use(looping);
      const g1 = await GuestSession.start(rt);
      const exhausted = await g1.say('loop forever');
      expect(looping.capturedRequests).toHaveLength(5);
      expect(exhausted.reply).toContain('could not finish that reply');
      expect(exhausted.reply).not.toBe('I have processed your request.');

      const answering = complete((req) =>
        (req.tools ?? []).length === 0
          ? { content: 'Here is what I found.' }
          : { toolCalls: [call('list_cities', {})] },
      );
      rt.use(answering);
      const g2 = await GuestSession.start(rt);
      const answered = await g2.say('keep looking');
      expect(answered.reply).toBe('Here is what I found.');
      expect(answering.capturedRequests).toHaveLength(5);

      rt.use(reactive);
    });
  });
});
