import { validate } from 'class-validator';
import { plainToInstance } from 'class-transformer';

import { UpdateTenantSettingsDto } from './update-tenant-settings.dto';

const build = (body: Record<string, unknown>) =>
  validate(plainToInstance(UpdateTenantSettingsDto, body));

describe('UpdateTenantSettingsDto.reviewRequestDelayMinutes', () => {
  it('accepts any subset of the supported delays', async () => {
    expect(await build({ reviewRequestDelayMinutes: [30] })).toHaveLength(0);
    expect(
      await build({ reviewRequestDelayMinutes: [30, 60, 120] }),
    ).toHaveLength(0);
    expect(await build({ reviewRequestDelayMinutes: [] })).toHaveLength(0);
  });

  it('accepts an omitted value (leaves the stored selection unchanged)', async () => {
    expect(await build({})).toHaveLength(0);
  });

  it('rejects a delay outside the supported set', async () => {
    const errors = await build({ reviewRequestDelayMinutes: [45] });
    expect(errors).toHaveLength(1);
    expect(errors[0].property).toBe('reviewRequestDelayMinutes');
  });

  it('rejects duplicate values', async () => {
    const errors = await build({ reviewRequestDelayMinutes: [30, 30] });
    expect(errors).toHaveLength(1);
  });

  it('rejects a non-array value', async () => {
    const errors = await build({ reviewRequestDelayMinutes: 30 });
    expect(errors).toHaveLength(1);
  });
});
