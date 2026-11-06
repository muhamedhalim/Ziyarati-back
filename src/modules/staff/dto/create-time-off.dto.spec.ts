import 'reflect-metadata';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';

import { CreateTimeOffDto } from './create-time-off.dto';

const base = { startDate: '2026-07-01', endDate: '2026-07-05' };
const run = (body: Record<string, unknown>) =>
  validate(plainToInstance(CreateTimeOffDto, { ...base, ...body }));

describe('CreateTimeOffDto reason', () => {
  it.each([undefined, null, '', '   ', 5])('rejects %p', async (reason) => {
    const errors = await run({ reason });
    expect(errors.some((e) => e.property === 'reason')).toBe(true);
  });

  it('accepts a real reason and trims it', async () => {
    const dto = plainToInstance(CreateTimeOffDto, { ...base, reason: '  Sick leave ' });
    expect(await validate(dto)).toHaveLength(0);
    expect(dto.reason).toBe('Sick leave');
  });
});
