import { BadRequestException } from '@nestjs/common';
import { GlobalValidationPipe } from '../pipes/global-validation.pipe';
import {
  inferIdentityDocumentType,
  resolveIdentityDocument,
  type IdentityDocumentState,
} from './identity-document';
import { UpdateStaffDto } from '../../modules/staff/dto/update-staff.dto';
import { CreateStaffWithNewUserDto } from '../../modules/staff/dto/create-staff-with-new-user.dto';

const pipe = new GlobalValidationPipe();
const run = (type: new () => object, body: unknown) =>
  pipe.transform(body, { type: 'body', metatype: type });
const rejects = async (type: new () => object, body: unknown) => {
  await expect(run(type, body)).rejects.toBeInstanceOf(BadRequestException);
};

const NONE: IdentityDocumentState = { number: null, type: null };
const ok = (r: ReturnType<typeof resolveIdentityDocument>) => {
  if ('error' in r) throw new Error(r.error);
  return r.value;
};
const err = (r: ReturnType<typeof resolveIdentityDocument>) => ('error' in r ? r.error : null);

describe('inferIdentityDocumentType', () => {
  it.each([
    ['1012345678', 'NATIONAL_ID'],
    ['2012345678', 'IQAMA'],
    ['3012345678', null],
    ['A1234567', null],
    ['101234567', null],
  ])('%s -> %s', (n, t) => expect(inferIdentityDocumentType(n)).toBe(t));
});

describe('resolveIdentityDocument - create', () => {
  it('Saudi employee: number only -> NATIONAL_ID inferred', () => {
    expect(ok(resolveIdentityDocument(NONE, { number: '1012345678' }))).toEqual({ number: '1012345678', type: 'NATIONAL_ID' });
  });
  it('resident: iqama inferred; Arabic-Indic digits normalised', () => {
    expect(ok(resolveIdentityDocument(NONE, { number: '٢٠١٢٣٤٥٦٧٨' }))).toEqual({ number: '2012345678', type: 'IQAMA' });
  });
  it('foreign employee: passport with explicit type, upper-cased', () => {
    expect(ok(resolveIdentityDocument(NONE, { number: ' ab123456 ', type: 'PASSPORT' }))).toEqual({ number: 'AB123456', type: 'PASSPORT' });
  });
  it('passport without a type is refused (never guessed)', () => {
    expect(err(resolveIdentityDocument(NONE, { number: 'AB123456' }))).toMatch(/nationalIdType is required/);
  });
  it.each<[string, string, 'NATIONAL_ID' | 'IQAMA' | 'PASSPORT']>([
    ['national ID starting with 2', '2012345678', 'NATIONAL_ID'],
    ['iqama starting with 1', '1012345678', 'IQAMA'],
    ['national ID with letters', '10123A5678', 'NATIONAL_ID'],
    ['national ID 9 digits', '101234567', 'NATIONAL_ID'],
    ['national ID 11 digits', '10123456789', 'NATIONAL_ID'],
    ['passport too short', 'AB12', 'PASSPORT'],
    ['passport with symbol', 'AB-123456', 'PASSPORT'],
    ['passport with space', 'AB 123456', 'PASSPORT'],
    ['passport too long', 'A'.repeat(21), 'PASSPORT'],
  ])('invalid combination: %s', (_n, number, type) => {
    expect(err(resolveIdentityDocument(NONE, { number, type }))).not.toBeNull();
  });
  it('type without a number is refused', () => {
    expect(err(resolveIdentityDocument(NONE, { type: 'PASSPORT' }))).toMatch(/requires nationalId/);
  });
});

describe('resolveIdentityDocument - update / legacy preservation', () => {
  const legacy: IdentityDocumentState = { number: 'P-99887', type: null };
  it('nothing sent leaves a legacy value untouched', () => {
    expect(ok(resolveIdentityDocument(legacy, {}))).toEqual(legacy);
  });
  it('re-sending the identical legacy number does not re-judge it', () => {
    expect(ok(resolveIdentityDocument(legacy, { number: 'P-99887' }))).toEqual(legacy);
  });
  it('changing a legacy value to a bad one is refused; to a good one is accepted', () => {
    expect(err(resolveIdentityDocument(legacy, { number: '123' }))).not.toBeNull();
    expect(ok(resolveIdentityDocument(legacy, { number: '1012345678' })).type).toBe('NATIONAL_ID');
  });
  it('changing only the type re-validates the STORED number (no bypass)', () => {
    const saved: IdentityDocumentState = { number: 'AB123456', type: 'PASSPORT' };
    expect(err(resolveIdentityDocument(saved, { type: 'NATIONAL_ID' }))).not.toBeNull();
    expect(err(resolveIdentityDocument(legacy, { type: 'PASSPORT' }))).not.toBeNull(); // hyphen
  });
  it('a new number keeps the stored type and is judged by it', () => {
    const saved: IdentityDocumentState = { number: 'AB123456', type: 'PASSPORT' };
    expect(ok(resolveIdentityDocument(saved, { number: 'cd987654' }))).toEqual({ number: 'CD987654', type: 'PASSPORT' });
    const sa: IdentityDocumentState = { number: '1012345678', type: 'NATIONAL_ID' };
    expect(err(resolveIdentityDocument(sa, { number: 'AB123456' }))).not.toBeNull();
  });
  it('null / blank clears number and type together', () => {
    const saved: IdentityDocumentState = { number: 'AB123456', type: 'PASSPORT' };
    expect(ok(resolveIdentityDocument(saved, { number: null }))).toEqual(NONE);
    expect(ok(resolveIdentityDocument(saved, { number: '' }))).toEqual(NONE);
  });
  it('the type cannot be cleared while a number remains', () => {
    const saved: IdentityDocumentState = { number: 'AB123456', type: 'PASSPORT' };
    expect(err(resolveIdentityDocument(saved, { type: null }))).toMatch(/cannot be cleared/);
  });
});

describe('staff DTOs (direct API call)', () => {
  it('create DTO class is wired with the identity fields', async () => {
    // Required create fields vary; assert the identity rules via a body that
    // fails ONLY on the identity field by comparing messages.
    let msg = '';
    try {
      await run(CreateStaffWithNewUserDto, { nationalId: 'AB123456', nationalIdType: 'NATIONAL_ID' });
    } catch (e) {
      msg = JSON.stringify((e as BadRequestException).getResponse());
    }
    expect(msg).toContain('nationalId must be a Saudi national ID');
  });
  it('update accepts valid pairs and clears', async () => {
    await expect(run(UpdateStaffDto, { nationalId: '1012345678', nationalIdType: 'NATIONAL_ID' })).resolves.toBeDefined();
    await expect(run(UpdateStaffDto, { nationalId: 'AB123456', nationalIdType: 'PASSPORT' })).resolves.toBeDefined();
    await expect(run(UpdateStaffDto, { nationalId: null, nationalIdType: null })).resolves.toBeDefined();
    await expect(run(UpdateStaffDto, { nationalId: '' })).resolves.toBeDefined();
  });
  it('update rejects bad format for the type sent in the same request', async () => {
    await rejects(UpdateStaffDto, { nationalId: 'AB123456', nationalIdType: 'NATIONAL_ID' });
    await rejects(UpdateStaffDto, { nationalId: '1012345678', nationalIdType: 'IQAMA' });
    await rejects(UpdateStaffDto, { nationalId: 'AB-1', nationalIdType: 'PASSPORT' });
  });
  it('rejects unknown types, non-strings, over-long and symbol values', async () => {
    await rejects(UpdateStaffDto, { nationalIdType: 'DRIVER_LICENSE' });
    await rejects(UpdateStaffDto, { nationalId: 1012345678 });
    await rejects(UpdateStaffDto, { nationalId: 'A'.repeat(300) });
    await rejects(UpdateStaffDto, { nationalId: '12345 67890' });
    await rejects(UpdateStaffDto, { nationalId: { $ne: 1 } });
  });
});
