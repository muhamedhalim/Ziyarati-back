import 'reflect-metadata';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';

import { SubscriptionPlan } from '../../entities/SaaS-Core/SubscriptionPlan';
import { CreatePlanDto, UpdatePlanDto } from './dto/upsert-plan.dto';
import { PLAN_LIMIT_FIELDS, PLAN_WRITABLE_LIMIT_FIELDS } from './plan-admin.service';
import { findPlanMisfits } from './plan-fit';
import { ENFORCED_RESOURCE_LIMITS } from '../entitlements/feature-registry';
import {
  RESOURCE_LIMIT_MAP,
  USAGE_METRIC_MAP,
  type ResourceMetric,
} from '../entitlements/usage-metric';

/**
 * The eight limits a plan is written with (/platform/subscriptions). Every one must be
 * (a) a real plan column the DTO can write, (b) validated as a positive whole
 * number (null = unlimited), and (c) actually enforced: either a monthly meter
 * in USAGE_METRIC_MAP or a reviewed entry of ENFORCED_RESOURCE_LIMITS.
 */
const FORM_LIMITS = [
  { dto: 'maxStorageBytes', column: 'max_storage_bytes' },
  { dto: 'maxAiTokens', column: 'max_ai_tokens' },
  { dto: 'maxUsers', column: 'max_users' },
  { dto: 'maxCampaigns', column: 'max_campaigns' },
  { dto: 'maxBranches', column: 'max_branches' },
  { dto: 'maxAppointments', column: 'max_appointments' },
  { dto: 'maxWhatsappNumbers', column: 'max_whatsapp_numbers' },
  { dto: 'maxInvoices', column: 'max_invoices' },
] as const;

const base = { name: 'P', price: 10, billingCycle: 'MONTHLY' };

const errorsFor = async (
  body: Record<string, unknown>,
  cls: new () => object = CreatePlanDto,
) =>
  (await validate(plainToInstance(cls, { ...base, ...body }))).map(
    (e) => e.property,
  );

describe('plan form limits — DTO contract', () => {
  it('accepts a plan with all six limits set', async () => {
    const errors = await errorsFor({
      maxStorageBytes: 5 * 1024 ** 3,
      maxAiTokens: 1_000_000,
      maxUsers: 10,
      maxCampaigns: 20,
      maxBranches: 3,
      maxAppointments: 500,
    });
    expect(errors).toEqual([]);
  });

  it('accepts null (unlimited) for every form limit, create and update', async () => {
    const nulls = Object.fromEntries(FORM_LIMITS.map((l) => [l.dto, null]));
    expect(await errorsFor(nulls)).toEqual([]);
    expect(await errorsFor(nulls, UpdatePlanDto)).toEqual([]);
  });

  it.each(FORM_LIMITS)(
    '$dto rejects negative, zero and decimal values',
    async ({ dto }) => {
      for (const bad of [-1, 0, 1.5]) {
        expect(await errorsFor({ [dto]: bad })).toContain(dto);
        expect(await errorsFor({ [dto]: bad }, UpdatePlanDto)).toContain(dto);
      }
    },
  );

  it('integer-column limits reject values beyond the 32-bit ceiling', async () => {
    for (const dto of [
      'maxUsers',
      'maxCampaigns',
      'maxBranches',
      'maxAppointments',
      'maxInvoices',
    ]) {
      expect(await errorsFor({ [dto]: 2_147_483_648 })).toContain(dto);
    }
  });

  it('bigint-column limits accept values above the 32-bit ceiling', async () => {
    expect(
      await errorsFor({
        maxAiTokens: 5_000_000_000,
        maxStorageBytes: 5_000_000_000,
      }),
    ).toEqual([]);
  });

  it('limitDeclarations may carry the form limits as unlimited', async () => {
    expect(
      await errorsFor({
        maxUsers: null,
        limitDeclarations: {
          maxUsers: 'unlimited',
          maxStorageBytes: 'unlimited',
        },
      }),
    ).toEqual([]);
  });
});

const LEGACY_LIMITS = [
  'maxWhatsappMessages', 'maxAiRequests', 'maxCustomers', 'maxCrmContacts',
  'maxConversations', 'maxUploadedFiles', 'maxApiCalls', 'maxEmails',
  'maxPayments', 'maxTransactions', 'maxKnowledgeBaseFiles',
  'maxTrainingFiles',
];

describe('plan form limits — legacy limits are rejected', () => {
  // Same flags as GlobalValidationPipe (whitelist + forbidNonWhitelisted).
  const strict = async (body: Record<string, unknown>, cls: new () => object) =>
    (
      await validate(plainToInstance(cls, { ...base, ...body }), {
        whitelist: true,
        forbidNonWhitelisted: true,
      })
    ).map((e) => e.property);

  it.each(LEGACY_LIMITS)('%s is refused on create and update', async (key) => {
    expect(await strict({ [key]: 5 }, CreatePlanDto)).toContain(key);
    expect(await strict({ [key]: 5 }, UpdatePlanDto)).toContain(key);
    expect(await strict({ [key]: null }, CreatePlanDto)).toContain(key);
  });

  it('the DTO declares no legacy property', () => {
    const dto = Object.keys(plainToInstance(CreatePlanDto, {}));
    for (const key of LEGACY_LIMITS) expect(dto).not.toContain(key);
    expect(PLAN_WRITABLE_LIMIT_FIELDS.map((f) => f.dto).sort()).toEqual(
      FORM_LIMITS.map((l) => l.dto).sort(),
    );
  });
});

describe('plan form limits — storage and enforcement mapping', () => {
  it('each form limit maps to a writable plan column (PLAN_LIMIT_FIELDS)', () => {
    for (const l of FORM_LIMITS) {
      expect(PLAN_LIMIT_FIELDS.find((f) => f.dto === l.dto)?.column).toBe(
        l.column,
      );
    }
  });

  it('each form limit is enforced: a monthly meter or a reviewed count cap', () => {
    const meters = Object.values(USAGE_METRIC_MAP).map(
      (m) => m.limitColumn,
    ) as string[];
    const enforcedColumns = [...ENFORCED_RESOURCE_LIMITS].map(
      (m: ResourceMetric) => RESOURCE_LIMIT_MAP[m],
    ) as string[];
    for (const l of FORM_LIMITS) {
      expect([...meters, ...enforcedColumns]).toContain(l.column);
    }
  });
});

describe('plan form limits — downgrade validation covers storage', () => {
  const plan = (limits: Record<string, number | null>) =>
    ({ id: 'p', name: 'Small', ...limits }) as unknown as SubscriptionPlan;

  const db = (bytes: number) =>
    ({
      query: jest.fn(async (sql: string) => {
        // No purchased capacity; otherwise only the storage ledger is read.
        if (sql.includes('tenant_entitlement_ledger')) return [];
        expect(sql).toContain('tenant_storage_objects');
        return [{ n: String(bytes) }];
      }),
      // No admin override.
      getRepository: () => ({ find: async () => [] }),
    }) as never;

  it('refuses a plan whose storage cap is below the bytes already stored', async () => {
    await expect(
      findPlanMisfits(
        db(3 * 1024 ** 3),
        't',
        plan({ max_storage_bytes: 1024 ** 3 }),
      ),
    ).resolves.toEqual([
      { limit: 'max_storage_bytes', current: 3 * 1024 ** 3, max: 1024 ** 3 },
    ]);
  });

  it('accepts a plan that holds the stored bytes, and an unlimited plan without querying', async () => {
    await expect(
      findPlanMisfits(db(1024), 't', plan({ max_storage_bytes: 1024 ** 3 })),
    ).resolves.toEqual([]);
    const d = db(1);
    await findPlanMisfits(d, 't', plan({ max_storage_bytes: null }));
    expect((d as unknown as { query: jest.Mock }).query).not.toHaveBeenCalled();
  });
});
