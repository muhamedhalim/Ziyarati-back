import 'reflect-metadata';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';

import { DeletePlanDto } from './delete-plan.dto';

const errorsFor = async (body: Record<string, unknown>) =>
  (await validate(plainToInstance(DeletePlanDto, body))).map((e) => e.property);

describe('DeletePlanDto', () => {
  it('accepts a reason and the typed plan name', async () => {
    expect(
      await errorsFor({
        reason: 'Retired product line',
        confirmName: 'Starter',
      }),
    ).toEqual([]);
  });

  it('requires a reason — the audit trail records WHY', async () => {
    expect(await errorsFor({ confirmName: 'Starter' })).toEqual(['reason']);
  });

  it('rejects a reason that is too short or too long', async () => {
    expect(await errorsFor({ reason: 'no', confirmName: 'Starter' })).toEqual([
      'reason',
    ]);
    expect(
      await errorsFor({ reason: 'x'.repeat(501), confirmName: 'Starter' }),
    ).toEqual(['reason']);
  });

  it('requires the confirmation name', async () => {
    expect(await errorsFor({ reason: 'Retired product line' })).toEqual([
      'confirmName',
    ]);
  });

  it('rejects non-string values', async () => {
    expect(
      (await errorsFor({ reason: 12345678, confirmName: { a: 1 } })).sort(),
    ).toEqual(['confirmName', 'reason']);
  });
});
