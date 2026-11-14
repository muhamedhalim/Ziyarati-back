import 'reflect-metadata';
import { PATH_METADATA, METHOD_METADATA } from '@nestjs/common/constants';
import { RequestMethod } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import {
  DocumentBuilder,
  SwaggerModule,
  type OpenAPIObject,
} from '@nestjs/swagger';
import { validate } from 'class-validator';
import { plainToInstance } from 'class-transformer';

import { IntegrationModule } from '../../integration/integration.module';
import { IntegrationMeController } from '../../integration/integration-me.controller';
import { IntegrationServicesController } from '../../integration/integration-services.controller';
import { IntegrationStaffController } from '../../integration/integration-staff.controller';
import { IntegrationCustomersController } from '../../integration/integration-customers.controller';
import { IntegrationAppointmentsController } from '../../integration/integration-appointments.controller';
import { IntegrationAvailabilityController } from '../../integration/integration-availability.controller';
import { IntegrationBranchesController } from '../../integration/integration-branches.controller';
import { IntegrationWriteCustomersController } from '../../integration/integration-write-customers.controller';
import { IntegrationWriteServicesController } from '../../integration/integration-write-services.controller';
import { IntegrationWriteStaffController } from '../../integration/integration-write-staff.controller';
import { IntegrationWriteAppointmentsController } from '../../integration/integration-write-appointments.controller';
import { IntegrationInboundWebhookController } from '../../integration-platform/inbound/inbound-webhook.controller';
import { UpsertRecordDto } from '../../integration-platform/dto/upsert-record.dto';
import { EXTERNAL_WRITABLE_FIELDS } from '../../integration-platform/write/source-of-truth';
import { INTEGRATION_RESOURCE } from '../../integration-platform/integration-platform.constants';
import {
  toIntegrationAppointment,
  toIntegrationBranch,
  toIntegrationCustomer,
  toIntegrationService,
  toIntegrationStaff,
} from '../../integration/integration.mappers';
import {
  IntegrationAppointmentDto,
  IntegrationBranchDto,
  IntegrationCustomerDto,
  IntegrationDayWindowsDto,
  IntegrationMeDto,
  IntegrationServiceDto,
  IntegrationStaffDto,
} from '../../integration/dto/integration-response.dto';
import {
  INTEGRATION_SCOPES,
  TENANT_GRANTABLE_SCOPES,
} from '../integration-scopes.constants';
import {
  REQUIRE_ANY_SCOPE_KEY,
  REQUIRE_SCOPES_KEY,
} from '../decorators/require-scopes.decorator';
import { IS_PUBLIC_KEY } from '../../auth/decorators/public.decorator';
import { ANY_PERMISSIONS_KEY } from '../../auth/decorators/require-any-permission.decorator';
import { PermissionsGuard } from '../../auth/guards/permissions.guard';
import { WEBHOOK_EVENTS } from '../webhook.constants';
import { INBOUND_EVENTS } from '../../integration-platform/integration-platform.constants';
import { ErrorCode } from '../../../common/errors';

import {
  API_PREFIX,
  APPOINTMENT_HINTS,
  ERROR_CODE_BY_STATUS,
  INBOUND_ROUTE,
  buildDeveloperDocs,
  upsertDataFields,
} from './developer-docs.builder';
import { DeveloperDocsController } from './developer-docs.controller';
import { DeveloperDocsRegistry } from './developer-docs.registry';
import {
  APPOINTMENT_EXAMPLE,
  BRANCH_EXAMPLE,
  CUSTOMER_EXAMPLE,
  DAY_WINDOWS_EXAMPLE,
  ME_EXAMPLE,
  REQUEST_EXAMPLES,
  SERVICE_EXAMPLE,
  STAFF_EXAMPLE,
} from './developer-docs.examples';
import type {
  DeveloperDocsBundle,
  DocSchemaNode,
} from './developer-docs.types';

const CONTROLLERS = [
  IntegrationMeController,
  IntegrationServicesController,
  IntegrationStaffController,
  IntegrationCustomersController,
  IntegrationAppointmentsController,
  IntegrationAvailabilityController,
  IntegrationBranchesController,
  IntegrationWriteCustomersController,
  IntegrationWriteServicesController,
  IntegrationWriteStaffController,
  IntegrationWriteAppointmentsController,
];

/**
 * Generates the OpenAPI document from the REAL integration controllers (decorators and all). A testing
 * module with mocked providers stands in for the DB-backed application: swagger only reads route metadata.
 */
async function generate(): Promise<OpenAPIObject> {
  const moduleRef = await Test.createTestingModule({ controllers: CONTROLLERS })
    .useMocker(() => ({}))
    .compile();
  const app = moduleRef.createNestApplication({ logger: false });
  app.setGlobalPrefix('api/v1');
  await app.init();
  const doc = SwaggerModule.createDocument(
    app,
    new DocumentBuilder().setTitle('t').setVersion('1').build(),
  );
  await app.close();
  return doc;
}

/** Routes a controller class really declares: `[METHOD, '/prefix/sub']`. */
function declaredRoutes(
  controller: new (...a: never[]) => unknown,
): [string, string][] {
  const base = Reflect.getMetadata(PATH_METADATA, controller) as string;
  const out: [string, string][] = [];
  for (const name of Object.getOwnPropertyNames(controller.prototype)) {
    const handler = (controller.prototype as Record<string, unknown>)[name];
    if (typeof handler !== 'function' || name === 'constructor') continue;
    const method = Reflect.getMetadata(METHOD_METADATA, handler as object) as
      | RequestMethod
      | undefined;
    if (method === undefined) continue;
    const sub =
      (Reflect.getMetadata(PATH_METADATA, handler as object) as string) || '';
    out.push([
      RequestMethod[method],
      `/${base}${sub && sub !== '/' ? `/${sub}` : ''}`.replace(
        /:(\w+)/g,
        '{$1}',
      ),
    ]);
  }
  return out;
}

/** Does `value` have exactly the shape `schema` describes? Returns the list of problems. */
function conforms(schema: DocSchemaNode, value: unknown, at = '$'): string[] {
  if (value === null)
    return schema.nullable ? [] : [`${at}: null but not nullable`];
  const problems: string[] = [];
  if (schema.type === 'array') {
    if (!Array.isArray(value)) return [`${at}: expected array`];
    if (schema.items)
      value.forEach((v, i) =>
        problems.push(...conforms(schema.items!, v, `${at}[${i}]`)),
      );
    return problems;
  }
  if (schema.type === 'object') {
    if (typeof value !== 'object' || Array.isArray(value))
      return [`${at}: expected object`];
    if (!schema.properties) return [];
    const obj = value as Record<string, unknown>;
    const known = new Set(schema.properties.map((p) => p.name));
    for (const k of Object.keys(obj))
      if (!known.has(k)) problems.push(`${at}.${k}: not in schema`);
    for (const p of schema.properties) {
      if (!(p.name in obj)) {
        if (p.required) problems.push(`${at}.${p.name}: missing`);
        continue;
      }
      problems.push(...conforms(p, obj[p.name], `${at}.${p.name}`));
    }
    return problems;
  }
  const t = typeof value;
  const want = schema.type === 'integer' ? 'number' : schema.type;
  if (t !== want) problems.push(`${at}: expected ${schema.type}, got ${t}`);
  if (schema.enum && !schema.enum.includes(value as string))
    problems.push(`${at}: not in enum`);
  return problems;
}

describe('developer docs bundle', () => {
  let doc: OpenAPIObject;
  let bundle: DeveloperDocsBundle;

  beforeAll(async () => {
    doc = await generate();
    bundle = buildDeveloperDocs(doc, new Date('2026-11-14T00:00:00Z'));
  });

  it('documents exactly the routes the integration controllers declare, plus the inbound receiver', () => {
    const declared = CONTROLLERS.flatMap((c) =>
      declaredRoutes(c).map(([m, p]) => `${m} ${API_PREFIX}${p}`),
    ).sort();
    const rest = bundle.operations
      .filter((o) => o.kind === 'rest')
      .map((o) => `${o.method} ${o.path}`)
      .sort();
    expect(rest).toEqual(declared);
    expect(rest).toHaveLength(16);
    expect(bundle.operations).toHaveLength(17);
    expect(new Set(bundle.operations.map((o) => o.id)).size).toBe(17);
  });

  it('every operation id is a stable readable slug', () => {
    expect(bundle.operations.map((o) => o.id)).toEqual(
      expect.arrayContaining([
        'get-integrations-me',
        'get-integrations-services-id',
        'post-integrations-appointments-upsert',
        'post-integrations-inbound-connectionid',
      ]),
    );
  });

  it('the inbound receiver route really exists on the controller (and is a POST)', () => {
    const [route] = declaredRoutes(IntegrationInboundWebhookController).filter(
      ([, p]) => p === `/${INBOUND_ROUTE.controller}/{connectionId}`,
    );
    expect(route?.[0]).toBe('POST');
    const op = bundle.operations.find((o) => o.kind === 'inbound-webhook')!;
    expect(op.path).toBe(
      `${API_PREFIX}/${INBOUND_ROUTE.controller}/{connectionId}`,
    );
    expect(op.auth.kind).toBe('hmac_signature');
  });

  it('never documents anything outside /integrations (no dashboard, admin or other internal route)', () => {
    for (const o of bundle.operations)
      expect(o.path.startsWith(`${API_PREFIX}/integrations/`)).toBe(true);
    // ... and the dashboard-only management routes are absent.
    const all = JSON.stringify(bundle);
    expect(all).not.toMatch(
      /platform\/api-keys|platform\/webhook|integrations\/connections|integrations\/sync|integrations\/imports|\/auth\//,
    );
  });

  it('every REST operation states the scopes the guard enforces — read from the same metadata', () => {
    const byRoute = new Map(
      bundle.operations.map((o) => [`${o.method} ${o.path}`, o]),
    );
    for (const c of CONTROLLERS) {
      const base = Reflect.getMetadata(PATH_METADATA, c) as string;
      for (const name of Object.getOwnPropertyNames(c.prototype)) {
        const handler = (c.prototype as unknown as Record<string, unknown>)[
          name
        ] as object;
        const method = Reflect.getMetadata(METHOD_METADATA, handler) as
          | RequestMethod
          | undefined;
        if (typeof handler !== 'function' || method === undefined) continue;
        const sub =
          (Reflect.getMetadata(PATH_METADATA, handler) as string) || '';
        const path =
          `${API_PREFIX}/${base}${sub && sub !== '/' ? `/${sub}` : ''}`.replace(
            /:(\w+)/g,
            '{$1}',
          );
        const op = byRoute.get(`${RequestMethod[method]} ${path}`)!;
        expect(op).toBeDefined();
        expect(op.auth.scopesAll).toEqual(
          Reflect.getMetadata(REQUIRE_SCOPES_KEY, handler) ?? [],
        );
        expect(op.auth.scopesAny).toEqual(
          Reflect.getMetadata(REQUIRE_ANY_SCOPE_KEY, handler) ?? [],
        );
      }
    }
  });

  it('every non-/me operation requires at least one real, tenant-grantable scope; /me needs none', () => {
    for (const o of bundle.operations.filter((x) => x.kind === 'rest')) {
      const scopes = [...o.auth.scopesAll, ...o.auth.scopesAny];
      if (o.id === 'get-integrations-me') {
        expect(scopes).toEqual([]);
        continue;
      }
      expect(scopes.length).toBeGreaterThan(0);
      for (const s of scopes) {
        expect(INTEGRATION_SCOPES).toContain(s);
        expect(TENANT_GRANTABLE_SCOPES).toContain(s);
      }
    }
    expect(bundle.reference.scopes).not.toContain('marketplace:discovery');
  });

  it('groups: every operation has a known group and groups come out in the documented order', () => {
    const groups = [...new Set(bundle.operations.map((o) => o.group))];
    expect(groups).toEqual([
      'auth',
      'branches',
      'services',
      'staff',
      'customers',
      'appointments',
      'availability',
      'inbound',
    ]);
  });

  it('query parameters of list endpoints are generated from the DTOs (page/limit present)', () => {
    const list = bundle.operations.find(
      (o) => o.id === 'get-integrations-services',
    )!;
    const names = list.parameters.map((p) => p.name);
    expect(names).toEqual(
      expect.arrayContaining(['page', 'limit', 'search', 'isActive']),
    );
    const limit = list.parameters.find((p) => p.name === 'limit')!;
    expect(limit.schema.maximum).toBe(100);
    const getOne = bundle.operations.find(
      (o) => o.id === 'get-integrations-services-id',
    )!;
    expect(getOne.parameters.find((p) => p.name === 'id')).toMatchObject({
      in: 'path',
      required: true,
    });
  });

  it('upsert operations expose the writable fields with the rules the domain DTO enforces', () => {
    for (const resource of Object.values(INTEGRATION_RESOURCE)) {
      const fields = upsertDataFields(resource);
      expect(fields.map((f) => f.name)).toEqual([
        ...EXTERNAL_WRITABLE_FIELDS[resource],
      ]);
    }
    const customer = bundle.operations.find(
      (o) => o.id === 'post-integrations-customers-upsert',
    )!;
    const phone = customer.body!.dataFields!.find((f) => f.name === 'phone')!;
    expect(phone.required).toBe(true);
    const fullName = customer.body!.dataFields!.find(
      (f) => f.name === 'full_name',
    )!;
    expect(fullName.required).toBe(false);
    expect(fullName.rules).toEqual(
      expect.arrayContaining([{ rule: 'maxLength', args: [255] }]),
    );
    const appt = bundle.operations.find(
      (o) => o.id === 'post-integrations-appointments-upsert',
    )!;
    expect(
      appt.body!.dataFields!.find((f) => f.name === 'startAt')!.required,
    ).toBe(true);
    expect(
      appt.body!.dataFields!.find((f) => f.name === 'endAt')!.required,
    ).toBe(false);
    expect(bundle.reference.appointmentHints).toEqual(APPOINTMENT_HINTS);
  });

  it('upsert request examples pass the real UpsertRecordDto and only use writable fields or documented hints', async () => {
    for (const [key, example] of Object.entries(REQUEST_EXAMPLES)) {
      const dto = plainToInstance(UpsertRecordDto, example);
      expect(await validate(dto)).toEqual([]);
      const resource =
        key.split('/')[2].replace(/s$/, '') === 'staff'
          ? 'staff'
          : key.split('/')[2].replace(/s$/, '');
      const writable = new Set<string>(
        EXTERNAL_WRITABLE_FIELDS[
          resource as keyof typeof EXTERNAL_WRITABLE_FIELDS
        ],
      );
      if (resource === 'appointment')
        APPOINTMENT_HINTS.forEach((h) => writable.add(h));
      for (const field of Object.keys((example as { data: object }).data))
        expect(writable).toContain(field);
    }
    expect(Object.keys(REQUEST_EXAMPLES)).toHaveLength(4);
  });

  it('every response example conforms to the response schema generated from the code', () => {
    for (const op of bundle.operations.filter((o) => o.kind === 'rest')) {
      for (const r of op.responses) {
        if (r.example === undefined) continue;
        if (r.status >= 400) continue; // error bodies are checked below
        expect(r.schema).toBeDefined();
        expect({ id: op.id, problems: conforms(r.schema!, r.example) }).toEqual(
          { id: op.id, problems: [] },
        );
      }
    }
  });

  it('every success response has an example and every read/upsert operation declares a typed 200', () => {
    for (const op of bundle.operations.filter((o) => o.kind === 'rest')) {
      const ok = op.responses.find((r) => r.status === 200)!;
      expect(ok).toBeDefined();
      expect(ok.example).toBeDefined();
      expect(ok.schema?.properties?.length).toBeGreaterThan(0);
    }
  });

  it('error examples use the runtime code table and match the shared error schema', () => {
    const op = bundle.operations.find(
      (o) => o.id === 'post-integrations-customers-upsert',
    )!;
    expect(op.responses.map((r) => r.status)).toEqual([
      200, 400, 401, 403, 404, 409, 413, 422, 429, 503,
    ]);
    for (const r of op.responses.filter((x) => x.status >= 400)) {
      expect((r.example as { code: string }).code).toBe(
        ERROR_CODE_BY_STATUS[r.status],
      );
      expect(Object.values(ErrorCode)).toContain(
        ERROR_CODE_BY_STATUS[r.status],
      );
      expect(r.schema).toBeUndefined(); // described once, in reference.errorSchema
      expect(conforms(bundle.reference.errorSchema, r.example)).toEqual([]);
    }
    expect(bundle.reference.errorSchema.properties?.map((p) => p.name)).toEqual(
      expect.arrayContaining(['statusCode', 'code', 'message', 'requestId']),
    );
  });

  it('response DTOs list exactly the keys the mappers return (drift guard)', () => {
    const keysOf = (cls: new () => object) =>
      (
        (Reflect.getMetadata(
          'swagger/apiModelPropertiesArray',
          cls.prototype,
        ) as string[]) ?? []
      )
        .map((k) => k.replace(/^:/, ''))
        .sort();
    const date = new Date('2026-10-01T08:00:00Z');
    const fixtures: [new () => object, object][] = [
      [
        IntegrationServiceDto,
        toIntegrationService({
          id: 'x',
          name: 'n',
          description: null,
          duration_minutes: 1,
          pricing_type: 'FIXED',
          base_price: null,
          is_active: true,
          category: null,
          created_at: date,
          updated_at: null,
        } as never),
      ],
      [
        IntegrationBranchDto,
        toIntegrationBranch({
          id: 'x',
          name: 'n',
          timezone: 'UTC',
          is_active: true,
        } as never),
      ],
      [
        IntegrationStaffDto,
        toIntegrationStaff({
          id: 'x',
          user: null,
          title: null,
          bio: null,
          is_available_for_booking: true,
          created_at: date,
        } as never),
      ],
      [
        IntegrationCustomerDto,
        toIntegrationCustomer({
          id: 'x',
          full_name: null,
          phone: 'p',
          email: null,
          is_active: true,
          created_at: date,
          updated_at: null,
        } as never),
      ],
      [
        IntegrationAppointmentDto,
        toIntegrationAppointment({
          id: 'x',
          start_at: date,
          end_at: date,
          status: 'CONFIRMED',
          source: 'PLATFORM',
          branch: { id: 'b' },
          staff: { id: 's' },
          customer: { id: 'c' },
          created_at: date,
          updated_at: null,
        } as never),
      ],
    ];
    for (const [cls, mapped] of fixtures)
      expect({ cls: cls.name, keys: keysOf(cls) }).toEqual({
        cls: cls.name,
        keys: Object.keys(mapped).sort(),
      });
    // /me: the keys the controller returns = describeOwn() + tenantName.
    expect(keysOf(IntegrationMeDto)).toEqual([
      'expiresAt',
      'keyId',
      'keyPrefix',
      'lastUsedAt',
      'name',
      'scopes',
      'tenantName',
    ]);
    // The standalone examples carry the same keys.
    expect(Object.keys(SERVICE_EXAMPLE).sort()).toEqual(
      keysOf(IntegrationServiceDto),
    );
    expect(Object.keys(BRANCH_EXAMPLE).sort()).toEqual(
      keysOf(IntegrationBranchDto),
    );
    expect(Object.keys(STAFF_EXAMPLE).sort()).toEqual(
      keysOf(IntegrationStaffDto),
    );
    expect(Object.keys(CUSTOMER_EXAMPLE).sort()).toEqual(
      keysOf(IntegrationCustomerDto),
    );
    expect(Object.keys(APPOINTMENT_EXAMPLE).sort()).toEqual(
      keysOf(IntegrationAppointmentDto),
    );
    expect(Object.keys(ME_EXAMPLE).sort()).toEqual(keysOf(IntegrationMeDto));
    expect(Object.keys(DAY_WINDOWS_EXAMPLE).sort()).toEqual(
      expect.arrayContaining(Object.keys(DAY_WINDOWS_EXAMPLE)),
    );
    expect(keysOf(IntegrationDayWindowsDto)).toEqual(
      expect.arrayContaining(['available', 'date', 'timezone', 'windows']),
    );
  });

  it('reference numbers and event lists come from the runtime constants', () => {
    expect(bundle.reference.inbound.events).toEqual([...INBOUND_EVENTS]);
    expect(bundle.reference.outbound.events).toEqual([...WEBHOOK_EVENTS]);
    expect(bundle.reference.limits.maxPageSize).toBe(100);
    expect(bundle.reference.limits.writePerMinutePerKey).toBeGreaterThan(0);
    expect(bundle.reference.outbound.maxAttempts).toBe(6);
    expect(bundle.reference.inbound.defaultScheme).toBe(
      'hmac_sha256_timestamped_v2',
    );
  });

  it('contains no secret-shaped value or internal-only detail', () => {
    const text = JSON.stringify(bundle);
    expect(text).not.toMatch(/whsec_[A-Za-z0-9_-]{8,}/);
    expect(text).not.toMatch(/zk_[A-Za-z0-9]{12,}/);
    expect(text).not.toMatch(
      /password|secret_key|BEGIN [A-Z ]*PRIVATE KEY|Bearer [A-Za-z0-9._-]{20,}/i,
    );
    expect(text).not.toMatch(
      /localhost|127\.0\.0\.1|ziyaratech\.com|amazonaws\.com/,
    );
  });
});

describe('DeveloperDocsController', () => {
  const bundle = {
    version: 1,
    generatedAt: 'x',
    operations: [],
    reference: {},
  } as unknown as DeveloperDocsBundle;

  it('serves the registered bundle', () => {
    const registry = new DeveloperDocsRegistry();
    registry.set(bundle);
    expect(new DeveloperDocsController(registry).get()).toBe(bundle);
  });

  it('fails closed (503) when no bundle has been registered', () => {
    expect(() =>
      new DeveloperDocsController(new DeveloperDocsRegistry()).get(),
    ).toThrow(expect.objectContaining({ code: ErrorCode.SERVICE_UNAVAILABLE }));
  });

  it('is authenticated (never @Public, never an API-key route) and gated by the Developer page permissions', () => {
    const handler = DeveloperDocsController.prototype.get;
    expect(Reflect.getMetadata(IS_PUBLIC_KEY, handler)).toBeUndefined();
    expect(
      Reflect.getMetadata(IS_PUBLIC_KEY, DeveloperDocsController),
    ).toBeUndefined();
    expect(Reflect.getMetadata('__guards__', DeveloperDocsController)).toEqual(
      expect.arrayContaining([PermissionsGuard]),
    );
    expect(Reflect.getMetadata(ANY_PERMISSIONS_KEY, handler)).toEqual(
      expect.arrayContaining([
        'platform.api-keys.read',
        'platform.integrations.read',
      ]),
    );
  });

  it('is never part of the integration-only public OpenAPI document', () => {
    const modules = Reflect.getMetadata(
      'controllers',
      IntegrationModule,
    ) as unknown[];
    expect(modules).not.toContain(DeveloperDocsController);
  });
});
