import { validate } from 'class-validator';
import { plainToInstance } from 'class-transformer';

import { UpdateTenantSettingsDto } from './update-tenant-settings.dto';

describe('UpdateTenantSettingsDto — reminder lead-time whitelist (T011)', () => {
  it('accepts every value in the supported set', async () => {
    const dto = plainToInstance(UpdateTenantSettingsDto, {
      reminderLeadMinutes: [1440, 180, 60],
    });
    expect(await validate(dto)).toHaveLength(0);
  });

  it('accepts an empty array (no reminders configured)', async () => {
    const dto = plainToInstance(UpdateTenantSettingsDto, {
      reminderLeadMinutes: [],
    });
    expect(await validate(dto)).toHaveLength(0);
  });

  it('rejects a free-form offset outside the supported set', async () => {
    const dto = plainToInstance(UpdateTenantSettingsDto, {
      reminderLeadMinutes: [45],
    });
    const errors = await validate(dto);
    expect(errors).not.toHaveLength(0);
    expect(errors[0].property).toBe('reminderLeadMinutes');
  });

  it('rejects a mix of a supported and an unsupported value', async () => {
    const dto = plainToInstance(UpdateTenantSettingsDto, {
      reminderLeadMinutes: [1440, 45],
    });
    expect(await validate(dto)).not.toHaveLength(0);
  });
});

describe('UpdateTenantSettingsDto — aiHumanTakeoverMinutes', () => {
  const check = (v: unknown) =>
    validate(
      plainToInstance(UpdateTenantSettingsDto, { aiHumanTakeoverMinutes: v }),
    );

  it.each([0, 1, 30, 1440])('accepts %p', async (v) => {
    expect(await check(v)).toHaveLength(0);
  });

  it('is optional', async () => {
    expect(
      await validate(plainToInstance(UpdateTenantSettingsDto, {})),
    ).toHaveLength(0);
  });

  it.each([-1, 1441, 1.5, '30', 'abc'])('rejects %p', async (v) => {
    const errors = await check(v);
    expect(errors).not.toHaveLength(0);
    expect(errors[0].property).toBe('aiHumanTakeoverMinutes');
  });
});

describe('UpdateTenantSettingsDto — aiScheduleMode / aiAssignmentMode', () => {
  const check = (body: Record<string, unknown>) =>
    validate(plainToInstance(UpdateTenantSettingsDto, body));

  it.each(['ALWAYS', 'WORKING_HOURS', 'OUTSIDE_WORKING_HOURS'])(
    'accepts aiScheduleMode %p',
    async (v) => {
      expect(await check({ aiScheduleMode: v })).toHaveLength(0);
    },
  );

  it.each(['ALL', 'ASSIGNED_ONLY'])(
    'accepts aiAssignmentMode %p',
    async (v) => {
      expect(await check({ aiAssignmentMode: v })).toHaveLength(0);
    },
  );

  it.each(['always', 'NIGHT', '', 1])(
    'rejects aiScheduleMode %p',
    async (v) => {
      const errors = await check({ aiScheduleMode: v });
      expect(errors.length).toBeGreaterThan(0);
    },
  );

  it.each(['all', 'NONE', '', 1])('rejects aiAssignmentMode %p', async (v) => {
    const errors = await check({ aiAssignmentMode: v });
    expect(errors.length).toBeGreaterThan(0);
  });
});

describe('UpdateTenantSettingsDto.reviewRequestDelayMinutes', () => {
  const build = (body: Record<string, unknown>) =>
    validate(plainToInstance(UpdateTenantSettingsDto, body));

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

// Settings audit 2026-12-11 (T-12): only the two clinic languages that exist.
describe('UpdateTenantSettingsDto — defaultLanguage', () => {
  const check = (v: unknown) =>
    validate(plainToInstance(UpdateTenantSettingsDto, { defaultLanguage: v }));

  it.each(['ar', 'en'])('accepts %s', async (v) => {
    expect(await check(v)).toHaveLength(0);
  });

  it.each(['fr', 'ar-SA', 'EN', ''])(
    'refuses %p (every reader would fall back to Arabic)',
    async (v) => {
      const errors = await check(v);
      expect(errors[0]?.property).toBe('defaultLanguage');
    },
  );
});

// Settings audit 2026-12-11 (T-02 / D-1).
describe('UpdateTenantSettingsDto — aiAfterHoursMessage', () => {
  const check = (v: unknown) =>
    validate(
      plainToInstance(UpdateTenantSettingsDto, { aiAfterHoursMessage: v }),
    );

  it('accepts a text, an empty string and null (null/blank remove it)', async () => {
    expect(await check('We are closed.')).toHaveLength(0);
    expect(await check('')).toHaveLength(0);
    expect(await check(null)).toHaveLength(0);
  });

  it('refuses more than 1000 characters and non-strings', async () => {
    expect((await check('x'.repeat(1001)))[0]?.property).toBe(
      'aiAfterHoursMessage',
    );
    expect((await check(42))[0]?.property).toBe('aiAfterHoursMessage');
  });
});
