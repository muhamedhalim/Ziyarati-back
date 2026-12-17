/**
 * Two promises that only hold if the WHOLE path keeps them, so both are proven from the
 * patient's message to the request the AI provider receives:
 *
 *  ID-*     the National ID / Iqama a patient types never reaches the provider, the chat
 *           history, the inbox timeline or the tool ledger, in either assistant;
 *  MODEL-*  `ai.default_model` (/platform/system-settings → "Default AI model") is the model
 *           the provider is actually asked for, in either assistant; an agent's own model wins,
 *           and an agent whose model is cleared follows the setting again.
 */
import { randomUUID } from 'node:crypto';

import { bootAudit, GuestSession, type AuditRuntime } from './fixtures/audit-runtime';
import { WhatsappInboundAiService } from '../../src/modules/whatsapp/whatsapp-inbound-ai.service';
import { SystemSettingService } from '../../src/modules/platform/system-setting.service';
import { SettingKey } from '../../src/modules/platform/settings.registry';
import { AiAgentService } from '../../src/modules/ai/ai-agent.service';
import { CustomerService } from '../../src/modules/crm/customer.service';
import {
  IDENTITY_PLACEHOLDER,
  readPatientIdentity,
} from '../../src/modules/public-booking/booking-patient-identity';
import { newIdNumber } from '../utils/patient-identity';

const LUNA = 'gpt-5.6-luna';
const TERRA = 'gpt-5.6-terra';

describe('Patient ID capture and the central model setting (det-11)', () => {
  let rt: AuditRuntime;
  const q = (sql: string, p: unknown[] = []) => rt.harness.dataSource.query(sql, p);
  const phone = () => `9665${Math.floor(10_000_000 + Math.random() * 89_999_999)}`;

  async function whatsapp(waId: string, text: string) {
    const { full } = rt.seed;
    const id = `wamid.det11-${randomUUID()}`;
    rt.provider.reset();
    rt.provider.script([{ content: 'ok' }]);
    await rt.harness.app.get(WhatsappInboundAiService).handleInboundValue(full.tenantId, {
      metadata: { phone_number_id: full.phoneNumberId },
      messages: [{ id, from: waId, type: 'text', text: { body: text } }],
      contacts: [{ wa_id: waId, profile: { name: 'Det11 Patient' } }],
    } as never);
    const [contact] = await q(
      `SELECT ai_conversation_id AS conv, "customerId" AS customer FROM whatsapp_contacts WHERE "tenantId"=$1 AND wa_id=$2`,
      [full.tenantId, waId],
    );
    return { id, conv: contact.conv as string, customerId: contact.customer as string };
  }

  async function guest(text: string, g?: GuestSession) {
    const session = g ?? (await GuestSession.start(rt));
    rt.provider.reset();
    rt.provider.script([{ content: 'ok' }]);
    await session.say(text);
    return session;
  }

  /** Every request made to the provider in the last turn. */
  const sentToProvider = () => JSON.stringify(rt.provider.capturedRequests);
  const modelUsed = () => rt.provider.capturedRequests.map((r) => r.model);
  const sessionOf = async (conv: string) =>
    (await q(`SELECT session FROM ai_conversations WHERE id=$1`, [conv]))[0].session;

  beforeAll(async () => {
    rt = await bootAudit();
  }, 240_000);
  afterAll(async () => {
    await rt?.close();
  }, 60_000);

  it('ID-1 WhatsApp: the number is captured for the booking and stored nowhere else', async () => {
    const number = newIdNumber(2);
    const t = await whatsapp(phone(), `رقم الإقامة ${number}`);

    expect(rt.provider.callCount).toBeGreaterThan(0);
    expect(sentToProvider()).not.toContain(number);
    expect(sentToProvider()).toContain(IDENTITY_PLACEHOLDER);
    expect(readPatientIdentity(await sessionOf(t.conv))).toEqual({ type: 'IQAMA', number });

    const history = await q(`SELECT content FROM ai_messages WHERE ai_conversation_id = $1`, [t.conv]);
    expect(JSON.stringify(history)).not.toContain(number);
    const inbox = await q(`SELECT content FROM messages WHERE wa_message_id = $1`, [t.id]);
    expect(inbox).toEqual([{ content: `رقم الإقامة ${IDENTITY_PLACEHOLDER}` }]);
  });

  it('ID-2 website: the same capture, through the same code', async () => {
    const number = newIdNumber(1);
    const g = await guest(`My name is Sara Ali, ID ${number}`);
    expect(sentToProvider()).not.toContain(number);
    expect(sentToProvider()).toContain(IDENTITY_PLACEHOLDER);
    expect(readPatientIdentity((await g.session()) as never)).toEqual({ type: 'NATIONAL_ID', number });
    const history = await q(`SELECT content FROM ai_messages WHERE ai_conversation_id = $1`, [g.conversationId]);
    expect(JSON.stringify(history)).not.toContain(number);
  });

  it('ID-3 a phone number is not taken for an ID', async () => {
    const t = await whatsapp(phone(), 'call me on 0512345678 please');
    expect((await sessionOf(t.conv)).patientIdentity ?? null).toBeNull();
    const inbox = await q(`SELECT content FROM messages WHERE wa_message_id = $1`, [t.id]);
    expect(inbox[0].content).toBe('call me on 0512345678 please');
  });

  it('ID-3b two different numbers: neither is kept, and neither stays in the chat, the inbox or the AI request', async () => {
    const [a, c] = [newIdNumber(1), newIdNumber(2)];
    const t = await whatsapp(phone(), `${a} or ${c}`);
    expect((await sessionOf(t.conv)).patientIdentity ?? null).toBeNull();
    const inbox = await q(`SELECT content FROM messages WHERE wa_message_id = $1`, [t.id]);
    for (const text of [sentToProvider(), inbox[0].content]) {
      expect(text).not.toContain(a);
      expect(text).not.toContain(c);
    }
  });

  it('ID-4 clinic records: matched only on ID AND name, never revealed or changed, and only inside one clinic', async () => {
    const customers = rt.harness.app.get(CustomerService);
    const { full, b } = rt.seed;
    const number = newIdNumber(1);
    const identity = { type: 'NATIONAL_ID' as const, number };
    const first = await customers.findOrCreateForBookingByIdentity(full.tenantId, { fullName: 'Huda Saleh', identity });
    expect(first.identityOnRecord).toBe(true);
    expect(first.customer).toMatchObject({ phone: '', national_id: number, national_id_type: 'NATIONAL_ID' });

    const same = await customers.findOrCreateForBookingByIdentity(full.tenantId, { fullName: ' huda  SALEH', identity });
    expect(same).toMatchObject({ identityOnRecord: true, customer: { id: first.customer.id } });

    // Somebody else typing her number gets a record of their own, without it.
    const other = await customers.findOrCreateForBookingByIdentity(full.tenantId, { fullName: 'Omar Nasser', identity });
    expect(other.identityOnRecord).toBe(false);
    expect(other.customer.id).not.toBe(first.customer.id);
    expect(other.customer.national_id ?? null).toBeNull();
    expect((await customers.findOneOrThrow(full.tenantId, first.customer.id)).full_name).toBe('Huda Saleh');

    const elsewhere = await customers.findOrCreateForBookingByIdentity(b.tenantId, { fullName: 'Huda Saleh', identity });
    expect(elsewhere.identityOnRecord).toBe(true);
    expect(elsewhere.customer.id).not.toBe(first.customer.id);

    // Two people with no phone are not "the same phone".
    const blank = await customers.findOrCreateForBookingByIdentity(full.tenantId, {
      fullName: 'Huda Saleh',
      identity: { type: 'NATIONAL_ID', number: newIdNumber(1) },
    });
    expect(blank.customer.id).not.toBe(first.customer.id);

    // WhatsApp: fills an empty field only; never replaces, never takes another patient's.
    expect(await customers.saveBookingIdentity(full.tenantId, other.customer.id, identity)).toBe(false);
    const own = { type: 'IQAMA' as const, number: newIdNumber(2) };
    expect(await customers.saveBookingIdentity(full.tenantId, other.customer.id, own)).toBe(true);
    expect(await customers.saveBookingIdentity(full.tenantId, other.customer.id, { type: 'IQAMA', number: newIdNumber(2) })).toBe(false);
    expect((await customers.findOneOrThrow(full.tenantId, other.customer.id)).national_id).toBe(own.number);
  });

  it('ID-5 the same new person booking twice at once gets one record holding the ID', async () => {
    const customers = rt.harness.app.get(CustomerService);
    const identity = { type: 'NATIONAL_ID' as const, number: newIdNumber(1) };
    const both = await Promise.all(
      [1, 2].map(() =>
        customers.findOrCreateForBookingByIdentity(rt.seed.full.tenantId, { fullName: 'Race Person', identity }),
      ),
    );
    expect(both[0].customer.id).toBe(both[1].customer.id);
    expect(both.every((r) => r.identityOnRecord)).toBe(true);
  });

  it('MODEL-1 changing the setting changes the model requested from the provider, in both assistants', async () => {
    const settings = rt.harness.app.get(SystemSettingService);
    const before = await settings.getTyped<string>(SettingKey.AI_DEFAULT_MODEL);
    try {
      for (const model of [LUNA, TERRA, LUNA]) {
        await settings.upsertByKey(SettingKey.AI_DEFAULT_MODEL, model);
        await whatsapp(phone(), 'hello');
        expect(modelUsed()).toEqual([model]);
        await guest('hello');
        expect(modelUsed()).toEqual([model]);
      }
    } finally {
      await settings.upsertByKey(SettingKey.AI_DEFAULT_MODEL, before);
    }
  });

  it('MODEL-2 a clinic agent with its own model keeps it; clearing that model returns it to the setting', async () => {
    const settings = rt.harness.app.get(SystemSettingService);
    const agents = rt.harness.app.get(AiAgentService);
    const { full } = rt.seed;
    const before = await settings.getTyped<string>(SettingKey.AI_DEFAULT_MODEL);
    const waId = phone();
    const { conv } = await whatsapp(waId, 'hello');
    const agent = await agents.create(full.tenantId, { name: 'Det11 agent', model: LUNA } as never);
    await q(`UPDATE ai_conversations SET "agentId"=$2 WHERE id=$1`, [conv, agent.id]);
    try {
      await settings.upsertByKey(SettingKey.AI_DEFAULT_MODEL, TERRA);
      await whatsapp(waId, 'hello again');
      expect(modelUsed()).toEqual([LUNA]); // the clinic's own choice wins

      await agents.update(full.tenantId, agent.id, { model: null } as never);
      await whatsapp(waId, 'and again');
      expect(modelUsed()).toEqual([TERRA]); // back to the central setting
    } finally {
      await settings.upsertByKey(SettingKey.AI_DEFAULT_MODEL, before);
      await q(`UPDATE ai_conversations SET "agentId"=NULL WHERE id=$1`, [conv]);
    }
  });
});
