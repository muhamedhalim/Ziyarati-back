import 'reflect-metadata';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { CreateStaffWithNewUserDto } from './create-staff-with-new-user.dto';

const base = { email: 'a@b.co', fullName: 'Sara Ali' };
const check = async (extra: Record<string, unknown>) =>
  (await validate(plainToInstance(CreateStaffWithNewUserDto, { ...base, ...extra }))).map(
    (e) => e.property,
  );

describe('CreateStaffWithNewUserDto.title', () => {
  it('is optional for a receptionist (explicit slug)', async () => {
    expect(await check({ roleSlug: 'receptionist' })).not.toContain('title');
  });
  it('is optional when roleSlug is omitted (defaults to receptionist)', async () => {
    expect(await check({})).not.toContain('title');
  });
  it('is required for a doctor', async () => {
    expect(await check({ roleSlug: 'doctor' })).toContain('title');
    expect(await check({ roleSlug: 'doctor', title: 'Dermatologist' })).not.toContain('title');
  });
  it('is required for the custom "other" role', async () => {
    expect(await check({ roleSlug: 'other', permissionSlugs: ['x.read'] })).toContain('title');
  });
  it('document type stays optional', async () => {
    expect(await check({ roleSlug: 'receptionist', nationalId: '1012345678' })).not.toContain('nationalIdType');
  });
});
