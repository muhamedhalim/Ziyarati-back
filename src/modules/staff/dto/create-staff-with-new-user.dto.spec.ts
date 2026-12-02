import 'reflect-metadata';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { CreateStaffWithNewUserDto } from './create-staff-with-new-user.dto';

const base = { email: 'a@b.co', fullName: 'Sara Ali' };
const check = async (extra: Record<string, unknown>) =>
  (
    await validate(
      plainToInstance(CreateStaffWithNewUserDto, { ...base, ...extra }),
      { whitelist: true, forbidNonWhitelisted: true },
    )
  ).map((e) => e.property);

describe('CreateStaffWithNewUserDto medical profile fields', () => {
  it('are all optional at the DTO level (the role rules live in the service)', async () => {
    expect(await check({})).toEqual([]);
  });
  it('accepts a grade, the flag and classification ids', async () => {
    expect(
      await check({
        roleSlug: 'doctor',
        isMedicalProvider: true,
        professionalTitle: 'CONSULTANT',
        classificationIds: ['11111111-1111-4111-8111-111111111111'],
      }),
    ).toEqual([]);
  });
  it('rejects an unknown grade, a non-uuid and a repeated classification', async () => {
    const id = '11111111-1111-4111-8111-111111111111';
    expect(await check({ professionalTitle: 'Dermatologist' })).toEqual([
      'professionalTitle',
    ]);
    expect(await check({ classificationIds: ['skin'] })).toEqual([
      'classificationIds',
    ]);
    expect(await check({ classificationIds: [id, id] })).toEqual([
      'classificationIds',
    ]);
  });
  it('no longer accepts the removed free-text job title', async () => {
    expect(await check({ title: 'Dermatologist' })).toEqual(['title']);
  });
  it('document type stays optional', async () => {
    expect(
      await check({ roleSlug: 'receptionist', nationalId: '1012345678' }),
    ).not.toContain('nationalIdType');
  });
});
