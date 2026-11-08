import 'reflect-metadata';
import { BadRequestException } from '@nestjs/common';
import { GlobalValidationPipe } from '../pipes/global-validation.pipe';
import { CreateCustomerDto } from '../../modules/crm/dto/create-customer.dto';
import { UpdateCustomerDto } from '../../modules/crm/dto/update-customer.dto';
import { UpdateCustomerProfileDto } from '../../modules/crm/dto/update-customer-profile.dto';
import { CreateWhatsappContactDto } from '../../modules/whatsapp/dto/create-whatsapp-contact.dto';
import { UpdateWhatsappContactDto } from '../../modules/whatsapp/dto/update-whatsapp-contact.dto';
import { BulkImportWhatsappContactsDto } from '../../modules/whatsapp/dto/bulk-import-whatsapp-contacts.dto';
import { SendTemplateMessageDto } from '../../modules/whatsapp/dto/send-template-message.dto';
import { AdoptLibraryTemplateDto } from '../../modules/whatsapp/dto/adopt-library-template.dto';
import { isValidWaId, toWaId } from '../utils/phone.util';

/**
 * "Direct API request" tests: bodies go through the SAME GlobalValidationPipe
 * main.ts installs, with no frontend in the way. Every phone-bearing entry point
 * must refuse a bad number and store the canonical form of a good one.
 */
const pipe = new GlobalValidationPipe();
const run = (type: new () => object, body: unknown) =>
  pipe.transform(body, { type: 'body', metatype: type }) as Promise<Record<string, unknown>>;
const rejects = (type: new () => object, body: unknown) =>
  expect(run(type, body)).rejects.toBeInstanceOf(BadRequestException);

describe('CRM customer phone — create (direct API)', () => {
  const create = (phone: unknown) => run(CreateCustomerDto, { phone });

  it.each([
    ['Saudi E.164', '+966501234567', '+966501234567'],
    ['Saudi national with trunk 0', '0501234567', '+966501234567'],
    ['Saudi with spaces/dashes/brackets', '+966 (50) 123-4567', '+966501234567'],
    ['Saudi with 00 prefix', '00966501234567', '+966501234567'],
    ['Egyptian mobile', '+201012345678', '+201012345678'],
    ['Emirati mobile', '+971501234567', '+971501234567'],
  ])('accepts %s and stores E.164', async (_label, input, stored) => {
    expect((await create(input)).phone).toBe(stored);
  });

  it.each([
    ['letters', '+96650ABC4567'],
    ['too short (incomplete) Saudi', '+96650123'],
    ['too long Saudi', '+9665012345678'],
    ['too long overall (>15 digits)', '+9665012345678901234'],
    ['Egyptian number missing a digit', '+20101234567'],
    ['Emirati number with extra digit', '+9715012345678'],
    ['country code typed twice', '+966966501234567'],
    ['symbols', '+966#501234567'],
    ['plus in the middle', '966+501234567'],
    ['empty', ''],
    ['unassigned country code', '+999501234567'],
    ['an object', { number: '+966501234567' }],
    ['an array', ['+966501234567']],
    ['an invalid number sent as a JSON number', 12345],
  ])('rejects %s', async (_label, input) => {
    await rejects(CreateCustomerDto, { phone: input });
  });

  it('rejects a missing phone', async () => {
    await rejects(CreateCustomerDto, {});
  });
});

describe('CRM customer phone — update (direct API)', () => {
  it('normalises a valid phone on update', async () => {
    expect((await run(UpdateCustomerDto, { phone: '0501234567' })).phone).toBe('+966501234567');
  });
  it('rejects an invalid phone on update', async () => {
    await rejects(UpdateCustomerDto, { phone: 'not-a-phone' });
    await rejects(UpdateCustomerDto, { phone: '+96650' });
  });
  it('leaves phone untouched when it is not part of the update', async () => {
    const out = await run(UpdateCustomerDto, { full_name: 'Sara' });
    expect(out.phone).toBeUndefined();
  });
  it('validates the emergency-contact phone, which stays optional', async () => {
    expect((await run(UpdateCustomerProfileDto, { emergency_contact_phone: '+201012345678' })).emergency_contact_phone).toBe(
      '+201012345678',
    );
    await expect(run(UpdateCustomerProfileDto, {})).resolves.toBeDefined();
    await rejects(UpdateCustomerProfileDto, { emergency_contact_phone: '12ab' });
  });
});

describe('WhatsApp ids (waId / toWaId)', () => {
  it('stores the digits-only form Meta webhooks use', async () => {
    for (const input of ['966501234567', '+966501234567', '+966 50 123 4567', '00966501234567', '0501234567']) {
      expect((await run(CreateWhatsappContactDto, { waId: input })).waId).toBe('966501234567');
    }
    expect((await run(CreateWhatsappContactDto, { waId: '201012345678' })).waId).toBe('201012345678');
  });

  it.each(['abc', '96650123', '9665012345678', '12345', '+999501234567', '', '966-ABC'])(
    'rejects %p on create and update',
    async (waId) => {
      await rejects(CreateWhatsappContactDto, { waId });
      await rejects(UpdateWhatsappContactDto, { waId });
    },
  );

  it('allows an update that does not touch waId', async () => {
    await expect(run(UpdateWhatsappContactDto, { displayName: 'Sara' })).resolves.toBeDefined();
  });

  it('validates every item of a bulk import', async () => {
    const ok = await run(BulkImportWhatsappContactsDto, { contacts: [{ waId: '0501234567' }] });
    expect((ok.contacts as Array<{ waId: string }>)[0].waId).toBe('966501234567');
    await rejects(BulkImportWhatsappContactsDto, { contacts: [{ waId: '966501234567' }, { waId: 'nope' }] });
  });

  it('validates a raw send destination', async () => {
    const base = { templateId: '3f0f3a3e-0a8a-4a52-9d59-3c4a8d0d6f11' };
    const sent = await run(SendTemplateMessageDto, { ...base, toWaId: '+971501234567' }).catch((e) => e);
    // The DTO may require other fields; what matters is toWaId is not the reason.
    if (!(sent instanceof Error)) expect(sent.toWaId).toBe('971501234567');
    else expect(JSON.stringify((sent as BadRequestException).getResponse())).not.toContain('toWaId');
    const bad = await run(SendTemplateMessageDto, { ...base, toWaId: 'abc' }).catch((e) => e);
    expect(JSON.stringify((bad as BadRequestException).getResponse())).toContain('toWaId');
  });

  it('helpers agree with the decorator', () => {
    expect(toWaId('+966 50 123 4567')).toBe('966501234567');
    expect(toWaId('abc')).toBeNull();
    expect(isValidWaId('966501234567')).toBe(true);
    expect(isValidWaId('+966501234567')).toBe(false); // stored form has no plus
    expect(isValidWaId('0501234567')).toBe(false);
  });
});

describe('library template call-button phone', () => {
  it('normalises to E.164 and stays optional', async () => {
    expect((await run(AdoptLibraryTemplateDto, { phoneNumber: '0501234567' })).phoneNumber).toBe('+966501234567');
    await expect(run(AdoptLibraryTemplateDto, {})).resolves.toBeDefined();
  });
  it('rejects look-alike strings the old regex accepted', async () => {
    await rejects(AdoptLibraryTemplateDto, { phoneNumber: '(((( ))))--- 1234' });
    await rejects(AdoptLibraryTemplateDto, { phoneNumber: '+966 12 34 56' });
  });
});
