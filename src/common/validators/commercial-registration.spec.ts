import { validate } from 'class-validator';
import {
  IsCommercialRegistrationNumber,
  isCommercialRegistrationNumber,
  ValidateIfCrProvided,
} from './commercial-registration';

class CreateDto {
  @IsCommercialRegistrationNumber()
  cr!: unknown;
}
class UpdateDto {
  @ValidateIfCrProvided()
  @IsCommercialRegistrationNumber()
  cr?: unknown;
}

describe('commercial registration number', () => {
  it.each(['1234567890', '0123456789', '0000000000'])('accepts %s', (v) => {
    expect(isCommercialRegistrationNumber(v)).toBe(true);
  });

  it.each([
    '123456789', // 9
    '12345678901', // 11
    '12345abc90',
    '12345-67890',
    '12345 67890',
    ' 1234567890',
    '1234567890 ',
    '١٢٣٤٥٦٧٨٩٠', // Arabic-Indic digits
    '１２３４５６７８９０', // full-width digits
    'CR-1234',
    '',
    1234567890, // numeric type is never accepted
    null,
    undefined,
  ])('rejects %p', (v) => {
    expect(isCommercialRegistrationNumber(v)).toBe(false);
  });

  it('create DTO: invalid value yields a validation error', async () => {
    const d = new CreateDto();
    d.cr = '123';
    expect(await validate(d)).toHaveLength(1);
  });

  it('update DTO: blank / absent legacy value is skipped, non-blank is checked', async () => {
    const blank = new UpdateDto();
    blank.cr = '';
    expect(await validate(blank)).toHaveLength(0);
    expect(await validate(new UpdateDto())).toHaveLength(0);
    const bad = new UpdateDto();
    bad.cr = 'CR-1';
    expect(await validate(bad)).toHaveLength(1);
    const ok = new UpdateDto();
    ok.cr = '0123456789';
    expect(await validate(ok)).toHaveLength(0);
  });
});
