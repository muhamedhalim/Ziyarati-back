import { Test } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { BadRequestException } from '@nestjs/common';

import {
  KNOWN_SETTING_KEYS,
  SETTINGS_REGISTRY,
  SettingKey,
} from './settings.registry';
import { SystemSettingService } from './system-setting.service';
import { SystemSetting } from '../../entities/System&Lookup/SystemSetting';
import { PlatformAdminAuditService } from './platform-admin-audit.service';
import { TenantContextService } from '../../core/tenant-context/tenant-context.service';
import {
  TRIAL_FINAL_WINDOW_DAYS,
  TRIAL_FOLLOW_UP_INTERVAL,
  normalizeFollowUpIntervalDays,
} from '../subscription-billing/trial-engagement.schedule';
import { createMockRepository } from '../../../test/utils/mock-factories';

describe('SETTINGS_REGISTRY', () => {
  it('has exactly one entry per SettingKey, each carrying its own key', () => {
    for (const key of Object.values(SettingKey)) {
      expect(SETTINGS_REGISTRY[key]).toBeDefined();
      expect(SETTINGS_REGISTRY[key].key).toBe(key);
      expect(KNOWN_SETTING_KEYS.has(key)).toBe(true);
    }
    expect(Object.keys(SETTINGS_REGISTRY)).toHaveLength(
      Object.values(SettingKey).length,
    );
  });

  describe('free-trial messaging', () => {
    it('the master switch is a boolean in the billing category and is OFF by default', () => {
      const def = SETTINGS_REGISTRY[SettingKey.TRIAL_MESSAGES_ENABLED];
      expect(SettingKey.TRIAL_MESSAGES_ENABLED).toBe(
        'billing.trial_messages_enabled',
      );
      expect(def.type).toBe('boolean');
      expect(def.category).toBe('billing');
      expect(def.default).toBe(false);
    });

    it('the follow-up interval is a whole-day number whose bounds are the schedule module’s', () => {
      const def = SETTINGS_REGISTRY[SettingKey.TRIAL_FOLLOWUP_INTERVAL_DAYS];
      expect(SettingKey.TRIAL_FOLLOWUP_INTERVAL_DAYS).toBe(
        'billing.trial_followup_interval_days',
      );
      expect(def.type).toBe('number');
      expect(def.category).toBe('billing');
      expect(def.unit).toBe('days');
      expect(def.step).toBe(1);
      expect(def.default).toBe(4);
      expect(def.min).toBe(TRIAL_FOLLOW_UP_INTERVAL.MIN);
      expect(def.max).toBe(TRIAL_FOLLOW_UP_INTERVAL.MAX);
      expect(def.default).toBe(TRIAL_FOLLOW_UP_INTERVAL.DEFAULT);
    });

    it('the registry default passes through the schedule normaliser unchanged', () => {
      const def = SETTINGS_REGISTRY[SettingKey.TRIAL_FOLLOWUP_INTERVAL_DAYS];
      expect(normalizeFollowUpIntervalDays(def.default)).toBe(def.default);
    });

    it('the interval description quotes the schedule’s final-message window, not a copy of it', () => {
      expect(
        SETTINGS_REGISTRY[SettingKey.TRIAL_FOLLOWUP_INTERVAL_DAYS].description,
      ).toContain(`${TRIAL_FINAL_WINDOW_DAYS} days before`);
    });

    it('leaves the existing trial duration setting untouched', () => {
      const def = SETTINGS_REGISTRY[SettingKey.TRIAL_DURATION_DAYS];
      expect(def).toMatchObject({
        default: 14,
        min: 1,
        max: 365,
        unit: 'days',
      });
    });
  });
});

describe('SystemSettingService — free-trial messaging keys (upsertByKey validation)', () => {
  let service: SystemSettingService;
  let settings: ReturnType<typeof createMockRepository>;

  beforeEach(async () => {
    settings = createMockRepository();
    settings.findOne.mockResolvedValue(null);
    settings.create.mockImplementation((v: unknown) => v);
    settings.save.mockImplementation(async (s: unknown) => s);
    const moduleRef = await Test.createTestingModule({
      providers: [
        SystemSettingService,
        { provide: getRepositoryToken(SystemSetting), useValue: settings },
        {
          provide: PlatformAdminAuditService,
          useValue: { record: jest.fn().mockResolvedValue(undefined) },
        },
        {
          provide: TenantContextService,
          useValue: { getUser: jest.fn().mockReturnValue({ id: 'sa-1' }) },
        },
      ],
    }).compile();
    service = moduleRef.get(SystemSettingService);
  });

  it('serves the registry defaults when no row exists (fresh install: feature off, 4 days)', async () => {
    await expect(
      service.getTyped(SettingKey.TRIAL_MESSAGES_ENABLED),
    ).resolves.toBe(false);
    await expect(
      service.getTyped(SettingKey.TRIAL_FOLLOWUP_INTERVAL_DAYS),
    ).resolves.toBe(4);
  });

  it('accepts a boolean for the master switch and nothing else', async () => {
    await expect(
      service.upsertByKey(SettingKey.TRIAL_MESSAGES_ENABLED, true),
    ).resolves.toMatchObject({ value: true });
    for (const bad of ['true', 1, 0, null, undefined]) {
      await expect(
        service.upsertByKey(SettingKey.TRIAL_MESSAGES_ENABLED, bad),
      ).rejects.toBeInstanceOf(BadRequestException);
    }
  });

  it('accepts whole intervals within 2–14 days, including both endpoints', async () => {
    for (const ok of [2, 4, 7, 14]) {
      await expect(
        service.upsertByKey(SettingKey.TRIAL_FOLLOWUP_INTERVAL_DAYS, ok),
      ).resolves.toMatchObject({
        value: ok,
      });
    }
  });

  it('rejects an interval that is out of range, fractional or not a number', async () => {
    for (const bad of [1, 0, -4, 15, 100, 4.5, Number.NaN, '4']) {
      await expect(
        service.upsertByKey(SettingKey.TRIAL_FOLLOWUP_INTERVAL_DAYS, bad),
      ).rejects.toBeInstanceOf(BadRequestException);
    }
  });
});

describe('SystemSettingService — whatsapp.opt_out_keywords (upsertByKey validation)', () => {
  let service: SystemSettingService;
  let settings: ReturnType<typeof createMockRepository>;

  beforeEach(async () => {
    settings = createMockRepository();
    settings.findOne.mockResolvedValue(null);
    settings.create.mockImplementation((v: unknown) => v);
    settings.save.mockImplementation(async (s: unknown) => s);
    const moduleRef = await Test.createTestingModule({
      providers: [
        SystemSettingService,
        { provide: getRepositoryToken(SystemSetting), useValue: settings },
        {
          provide: PlatformAdminAuditService,
          useValue: { record: jest.fn().mockResolvedValue(undefined) },
        },
        {
          provide: TenantContextService,
          useValue: { getUser: jest.fn().mockReturnValue({ id: 'sa-1' }) },
        },
      ],
    }).compile();
    service = moduleRef.get(SystemSettingService);
  });

  const key = SettingKey.WHATSAPP_OPT_OUT_KEYWORDS;

  it('accepts the shipped default and a sensible custom list', async () => {
    const def = SETTINGS_REGISTRY[key].default as string;
    await expect(service.upsertByKey(key, def)).resolves.toBeDefined();
    await expect(
      service.upsertByKey(key, 'stop،إيقاف, quit'),
    ).resolves.toBeDefined();
  });

  it('rejects an empty value — it would switch opt-out detection off platform-wide', async () => {
    await expect(service.upsertByKey(key, '')).rejects.toThrow(
      BadRequestException,
    );
    await expect(service.upsertByKey(key, ' , ، ')).rejects.toThrow(
      /at least one keyword/,
    );
    expect(settings.save).not.toHaveBeenCalled();
  });

  it('rejects an everyday word and names it in the message', async () => {
    await expect(service.upsertByKey(key, 'stop,cancel')).rejects.toThrow(
      /keyword "cancel" is an everyday word/,
    );
    await expect(service.upsertByKey(key, 'stop,نعم')).rejects.toThrow(
      BadRequestException,
    );
    expect(settings.save).not.toHaveBeenCalled();
  });

  it('still rejects a non-string by type before the keyword rule runs', async () => {
    await expect(service.upsertByKey(key, 42)).rejects.toThrow(/must be a string/);
  });

  it('the per-key validator never leaks onto the wire (functions drop out of JSON)', () => {
    const json = JSON.parse(JSON.stringify(SETTINGS_REGISTRY[key]));
    expect(json.validate).toBeUndefined();
    expect(json.default).toBe(SETTINGS_REGISTRY[key].default);
  });

  it('every other setting is unaffected (no validate hook added elsewhere)', () => {
    const withHook = Object.values(SETTINGS_REGISTRY)
      .filter((d) => typeof d.validate === 'function')
      .map((d) => d.key);
    expect(withHook).toEqual([key]);
  });
});

describe('SETTINGS_REGISTRY — ai.default_temperature wording', () => {
  const description = SETTINGS_REGISTRY[SettingKey.AI_DEFAULT_TEMP].description;

  it('says what the value really is: the starting value for new agents and agent-less turns', () => {
    expect(description).toMatch(/newly created/i);
    expect(description).toMatch(/no agent/i);
    expect(description).toMatch(/does not change existing agents/i);
  });

  it('no longer claims it applies to agents "that have no temperature of its own" (every agent has one)', () => {
    expect(description).not.toMatch(/no temperature of its own/i);
  });
});
