import 'reflect-metadata';
import type { OpenAPIObject } from '@nestjs/swagger';
import { getMetadataStorage } from 'class-validator';

import {
  INTEGRATION_RESOURCE,
  type IntegrationResource,
} from '../../integration-platform/integration-platform.constants';
import {
  ADMISSION_LIMITS,
  ADMISSION_OP,
  DEFAULT_WEBHOOK_SIGNATURE_SCHEME,
  INBOUND_EVENTS,
  INBOUND_HEADER,
  INBOUND_REJECTION,
  INBOUND_EVENT_RETENTION_DAYS,
  LEGACY_WEBHOOK_SIGNATURE_SCHEMES,
  WEBHOOK_MAX_TOLERANCE_SECONDS,
  WEBHOOK_TIMESTAMP_TOLERANCE_SECONDS,
} from '../../integration-platform/integration-platform.constants';
import { EXTERNAL_WRITABLE_FIELDS } from '../../integration-platform/write/source-of-truth';
import { CreateCustomerDto } from '../../crm/dto/create-customer.dto';
import { CreateServiceDto } from '../../services/dto/create-service.dto';
import { UpdateStaffDto } from '../../staff/dto/update-staff.dto';
import { CreateAppointmentDto } from '../../appointment/dto/create-appointment.dto';
import { TENANT_GRANTABLE_SCOPES } from '../integration-scopes.constants';
import { DEFAULT_RATE_PER_MINUTE } from '../guards/api-key-auth.guard';
import {
  WEBHOOK_DELIVERY_DEFAULT_BACKOFF_MS,
  WEBHOOK_DELIVERY_DEFAULT_MAX_ATTEMPTS,
  WEBHOOK_DELIVERY_DEFAULT_TIMEOUT_MS,
  WEBHOOK_EVENTS,
  WEBHOOK_HEADER,
} from '../webhook.constants';
import { INTEGRATION_MAX_BODY_BYTES } from '../../../config/integration-api-guide';
import { ErrorCode } from '../../../common/errors';

import type {
  DeveloperDocsBundle,
  DeveloperDocsReference,
  DocField,
  DocFieldRule,
  DocOperation,
  DocParameter,
  DocResponse,
  DocSchemaNode,
  DocSchemaProperty,
} from './developer-docs.types';
import {
  ERROR_MESSAGE_EXAMPLE,
  INBOUND_BODY_EXAMPLE,
  ID,
  REQUEST_EXAMPLES,
  RESPONSE_EXAMPLES,
} from './developer-docs.examples';

/** The global route prefix the documented paths are served under (main.ts `setGlobalPrefix`). */
export const API_PREFIX = '/api/v1';

/** Status → the stable `code` of the runtime's error body (mirrors `ErrorCode`'s own status table). */
export const ERROR_CODE_BY_STATUS: Record<number, ErrorCode> = {
  400: ErrorCode.VALIDATION_ERROR,
  401: ErrorCode.UNAUTHORIZED,
  403: ErrorCode.FORBIDDEN,
  404: ErrorCode.NOT_FOUND,
  409: ErrorCode.CONFLICT,
  413: ErrorCode.VALIDATION_ERROR,
  422: ErrorCode.UNPROCESSABLE_ENTITY,
  429: ErrorCode.RATE_LIMITED,
  503: ErrorCode.SERVICE_UNAVAILABLE,
};

/** Domain DTO whose validators the upsert pipeline applies to `data` for each resource. */
const UPSERT_DTO: Record<IntegrationResource, new () => object> = {
  [INTEGRATION_RESOURCE.CUSTOMER]: CreateCustomerDto,
  [INTEGRATION_RESOURCE.SERVICE]: CreateServiceDto,
  [INTEGRATION_RESOURCE.STAFF]: UpdateStaffDto,
  [INTEGRATION_RESOURCE.APPOINTMENT]: CreateAppointmentDto,
};

/** Route segment → upsert resource. */
const RESOURCE_BY_SEGMENT: Record<string, IntegrationResource> = {
  customers: INTEGRATION_RESOURCE.CUSTOMER,
  services: INTEGRATION_RESOURCE.SERVICE,
  staff: INTEGRATION_RESOURCE.STAFF,
  appointments: INTEGRATION_RESOURCE.APPOINTMENT,
};

/** Non-column appointment hints the adapter reads (see `appointmentAdapter` in the write pipeline). */
export const APPOINTMENT_HINTS = [
  'customerExternalId',
  'staffExternalId',
  'serviceExternalIds',
  'action',
  'reason',
];

/** Metadata key `@ApiProperty` writes per property (`@nestjs/swagger`'s API_MODEL_PROPERTIES; not importable — package `exports`). */
const API_MODEL_PROPERTIES = 'swagger/apiModelProperties';

type RawSchema = Record<string, any>;

// ───────────────────────────── schema normalisation ─────────────────────────────

const MAX_DEPTH = 5;

function resolveRef(doc: OpenAPIObject, schema: RawSchema): RawSchema {
  const ref = schema?.$ref as string | undefined;
  if (!ref) return schema;
  const name = ref.replace('#/components/schemas/', '');
  return (doc.components?.schemas?.[name] as RawSchema) ?? {};
}

export function toSchemaNode(
  doc: OpenAPIObject,
  raw: RawSchema | undefined,
  depth = 0,
): DocSchemaNode {
  if (!raw) return { type: 'object' };
  let s = resolveRef(doc, raw);
  // `allOf: [{ $ref }]` wrappers (nullable refs) — merge the single member.
  if (Array.isArray(s.allOf) && s.allOf.length) {
    s = {
      ...s.allOf.reduce(
        (acc: RawSchema, m: RawSchema) => ({ ...acc, ...resolveRef(doc, m) }),
        {},
      ),
      ...s,
      allOf: undefined,
    };
  }
  const node: DocSchemaNode = {
    type:
      typeof s.type === 'string' ? s.type : s.properties ? 'object' : 'object',
  };
  if (s.format) node.format = s.format;
  if (s.description) node.description = s.description;
  if (s.nullable) node.nullable = true;
  if (Array.isArray(s.enum)) node.enum = s.enum;
  if (s.example !== undefined) node.example = s.example;
  if (s.default !== undefined) node.default = s.default;
  if (typeof s.minimum === 'number') node.minimum = s.minimum;
  if (typeof s.maximum === 'number') node.maximum = s.maximum;
  if (depth >= MAX_DEPTH) return node;
  if (s.items) node.items = toSchemaNode(doc, s.items, depth + 1);
  if (s.properties) {
    const required = new Set<string>(s.required ?? []);
    node.properties = Object.entries(
      s.properties as Record<string, RawSchema>,
    ).map(([name, p]) => ({
      name,
      required: required.has(name),
      ...toSchemaNode(doc, p, depth + 1),
    })) as DocSchemaProperty[];
  }
  return node;
}

// ───────────────────────────── field rules (class-validator) ─────────────────────────────

/** Validators that only describe optionality/conditionals, not a constraint on the value. */
const NON_CONSTRAINT = new Set([
  'conditionalValidation',
  'nestedValidation',
  'whitelistValidation',
]);

/** The validation rules the domain DTO enforces on one property, from class-validator's own metadata. */
export function fieldRules(
  dto: new () => object,
  property: string,
): { optional: boolean; rules: DocFieldRule[] } {
  const metas = getMetadataStorage().getTargetValidationMetadatas(
    dto,
    '',
    false,
    false,
  ) as Array<{
    propertyName: string;
    type: string;
    name?: string;
    constraints?: unknown[];
  }>;
  const own = metas.filter((m) => m.propertyName === property);
  const optional = own.some((m) => m.type === 'conditionalValidation');
  const rules: DocFieldRule[] = [];
  for (const m of own) {
    if (NON_CONSTRAINT.has(m.type)) continue;
    const rule = m.name ?? m.type;
    const args = (m.constraints ?? []).filter(
      (c) =>
        c === null ||
        ['string', 'number', 'boolean'].includes(typeof c) ||
        Array.isArray(c),
    );
    // Skip duplicates (the same decorator applied via inheritance).
    if (
      rules.some(
        (r) =>
          r.rule === rule &&
          JSON.stringify(r.args) ===
            JSON.stringify(args.length ? args : undefined),
      )
    )
      continue;
    rules.push(args.length ? { rule, args } : { rule });
  }
  return { optional, rules };
}

function designType(dto: new () => object, property: string): string {
  const t = Reflect.getMetadata('design:type', dto.prototype, property) as
    | { name?: string }
    | undefined;
  const name = (t?.name ?? 'string').toLowerCase();
  return name === 'array'
    ? 'array'
    : name === 'number' || name === 'boolean' || name === 'string'
      ? name
      : 'string';
}

export function upsertDataFields(resource: IntegrationResource): DocField[] {
  const dto = UPSERT_DTO[resource];
  return EXTERNAL_WRITABLE_FIELDS[resource].map((name) => {
    const api = (Reflect.getMetadata(
      API_MODEL_PROPERTIES,
      dto.prototype,
      name,
    ) ?? {}) as RawSchema;
    const { optional, rules } = fieldRules(dto, name);
    const type = Array.isArray(api.enum)
      ? 'string'
      : typeof api.type === 'string'
        ? api.type
        : designType(dto, name);
    return {
      name,
      required: !optional && api.required !== false,
      type,
      ...(api.format ? { format: api.format } : {}),
      ...(api.description ? { description: api.description } : {}),
      ...(api.example !== undefined ? { example: api.example } : {}),
      ...(Array.isArray(api.enum) ? { enum: api.enum } : {}),
      rules,
    };
  });
}

// ───────────────────────────── operations ─────────────────────────────

const slug = (method: string, path: string) =>
  `${method}-${path.replace(API_PREFIX, '').replace(/[{}]/g, '').replace(/\//g, '-')}`
    .toLowerCase()
    .replace(/-+/g, '-')
    .replace(/-$/, '');

/** `/api/v1/integrations/services/{id}` → `/integrations/services/{id}` (the form examples are keyed by). */
const routeKey = (method: string, path: string) =>
  `${method} ${path.replace(API_PREFIX, '')}`;

function groupOf(path: string): string {
  const seg = path.replace(`${API_PREFIX}/integrations/`, '').split('/')[0];
  return seg === 'me' ? 'auth' : seg;
}

function errorExample(status: number, path: string): unknown {
  return {
    statusCode: status,
    error: 'AppError',
    code: ERROR_CODE_BY_STATUS[status] ?? 'ERROR',
    message: ERROR_MESSAGE_EXAMPLE[status] ?? 'Error',
    path,
    timestamp: '2026-11-14T10:00:00.000Z',
    requestId: '8d1f6a52-3c4b-4e7a-9b0c-1d2e3f4a5b6c',
  };
}

/** Adds the Idempotency-Key header (a documented `@ApiHeader`) as a header parameter, as swagger already does. */
function operationFromOpenApi(
  doc: OpenAPIObject,
  path: string,
  method: 'get' | 'post',
  op: RawSchema,
): DocOperation | null {
  if (!path.startsWith(`${API_PREFIX}/integrations/`)) return null;
  const M = method.toUpperCase() as 'GET' | 'POST';
  const key = routeKey(M, path);

  const parameters: DocParameter[] = ((op.parameters ?? []) as RawSchema[]).map(
    (p) => ({
      name: p.name,
      in: p.in,
      required: !!p.required,
      ...(p.description ? { description: p.description } : {}),
      schema: toSchemaNode(doc, p.schema),
    }),
  );

  const responses: DocResponse[] = Object.entries(
    op.responses as Record<string, RawSchema>,
  )
    .map(([code, r]) => {
      const status = Number(code);
      const schemaRaw = r.content?.['application/json']?.schema as
        | RawSchema
        | undefined;
      const out: DocResponse = { status, description: r.description ?? '' };
      // Error bodies all share one shape: it is described once in `reference.errorSchema`, not per status.
      if (schemaRaw && status < 400) out.schema = toSchemaNode(doc, schemaRaw);
      if (status === 200 || status === 201) {
        const ex = RESPONSE_EXAMPLES[key];
        if (ex !== undefined) out.example = ex;
      } else if (status >= 400) {
        out.example = errorExample(status, path);
      }
      return out;
    })
    .sort((a, b) => a.status - b.status);

  const segment = path.replace(`${API_PREFIX}/integrations/`, '').split('/')[0];
  const isUpsert = M === 'POST' && path.endsWith('/upsert');
  const resource = isUpsert ? RESOURCE_BY_SEGMENT[segment] : undefined;

  const bodyRaw = op.requestBody?.content?.['application/json']?.schema as
    | RawSchema
    | undefined;
  const body: DocOperation['body'] = bodyRaw
    ? {
        contentType: 'application/json',
        schema: toSchemaNode(doc, bodyRaw),
        ...(REQUEST_EXAMPLES[key] !== undefined
          ? { example: REQUEST_EXAMPLES[key] }
          : {}),
        ...(resource
          ? { dataFields: upsertDataFields(resource), resource }
          : {}),
      }
    : undefined;

  return {
    id: slug(M, path),
    group: groupOf(path),
    kind: 'rest',
    method: M,
    path,
    summary: op.summary ?? '',
    description: op.description ?? '',
    auth: {
      kind: 'api_key',
      scopesAll: (op['x-required-scopes'] as string[] | undefined) ?? [],
      scopesAny: (op['x-required-any-scope'] as string[] | undefined) ?? [],
    },
    parameters,
    ...(body ? { body } : {}),
    responses,
  };
}

/**
 * The signed inbound-webhook receiver. It lives in `IntegrationPlatformModule`
 * (which also holds dashboard-only routes, so it cannot be scanned wholesale);
 * its route and headers are taken from the controller and constants, and
 * `developer-docs.builder.spec.ts` asserts the route against the controller's
 * real Nest metadata.
 */
export const INBOUND_ROUTE = {
  controller: 'integrations/inbound',
  handler: ':connectionId',
} as const;

export function inboundOperation(): DocOperation {
  const path = `${API_PREFIX}/integrations/inbound/{connectionId}`;
  const reasons = [
    INBOUND_REJECTION.EVENT_NOT_ALLOWED,
    INBOUND_REJECTION.UNSUPPORTED_EVENT,
    INBOUND_REJECTION.MISSING_EXTERNAL_ID,
    INBOUND_REJECTION.PROTECTED_FIELDS,
    INBOUND_REJECTION.MALFORMED,
    INBOUND_REJECTION.HEADER_BODY_MISMATCH,
    INBOUND_REJECTION.CONNECTION_INACTIVE,
  ];
  const header = (name: string, description: string): DocParameter => ({
    name,
    in: 'header',
    required: true,
    description,
    schema: { type: 'string' },
  });
  return {
    id: slug('POST', path),
    group: 'inbound',
    kind: 'inbound-webhook',
    method: 'POST',
    path,
    summary: 'Receive an inbound integration event',
    description:
      'No API key. The request is authenticated by an HMAC-SHA256 signature over the exact raw body, made with the endpoint signing secret. ' +
      `Accepted: 202 (queued). Duplicate event id: 200. Signature/timestamp/replay failure: 403. Refused: 422 with context.reason (${reasons.join(', ')}).`,
    auth: { kind: 'hmac_signature', scopesAll: [], scopesAny: [] },
    parameters: [
      {
        name: 'connectionId',
        in: 'path',
        required: true,
        description: 'The connection that owns the signing secret.',
        schema: { type: 'string', format: 'uuid' },
      },
      header(
        INBOUND_HEADER.SIGNATURE,
        `sha256=<hex HMAC-SHA256> (default scheme ${DEFAULT_WEBHOOK_SIGNATURE_SCHEME})`,
      ),
      header(
        INBOUND_HEADER.TIMESTAMP,
        `Unix time in seconds, within ±${WEBHOOK_TIMESTAMP_TOLERANCE_SECONDS} s of the server clock by default`,
      ),
      header(
        INBOUND_HEADER.EVENT_ID,
        'Unique id of this event — the replay key',
      ),
      header(
        INBOUND_HEADER.EVENT_TYPE,
        `One of: ${INBOUND_EVENTS.join(', ')} (and enabled on the endpoint)`,
      ),
    ],
    body: {
      contentType: 'application/json',
      schema: {
        type: 'object',
        properties: [
          {
            name: 'externalId',
            required: true,
            type: 'string',
            description: "The external system's own id for the record.",
          },
          {
            name: 'data',
            required: true,
            type: 'object',
            description:
              'The writable fields of the resource (same names as the upsert endpoints).',
          },
        ],
      },
      example: INBOUND_BODY_EXAMPLE,
    },
    responses: [
      {
        status: 202,
        description: 'Accepted and queued. Processing is asynchronous.',
        example: { received: true, eventId: 'evt_01', status: 'accepted' },
      },
      {
        status: 200,
        description:
          'Duplicate of an event id already held — a safe acknowledgement; do not resend.',
      },
      {
        status: 403,
        description:
          'Signature, timestamp or replay check failed (context.reason).',
        example: errorExample(403, path),
      },
      {
        status: 422,
        description: 'Authenticated but refused (context.reason).',
        example: errorExample(422, path),
      },
      {
        status: 429,
        description:
          'Over the signed-event budget, or the separate failed-authentication budget; honour Retry-After.',
        example: errorExample(429, path),
      },
    ],
  };
}

// ───────────────────────────── reference ─────────────────────────────

export function buildReference(doc?: OpenAPIObject): DeveloperDocsReference {
  const write = ADMISSION_LIMITS[ADMISSION_OP.WRITE];
  const inbound = ADMISSION_LIMITS[ADMISSION_OP.INBOUND_WEBHOOK];
  return {
    apiPrefix: API_PREFIX,
    limits: {
      readPerMinutePerKey: DEFAULT_RATE_PER_MINUTE,
      writePerMinutePerKey: write.perKeyPerMin ?? 0,
      writePerMinutePerClinic: write.perTenantPerMin,
      inboundPerMinutePerConnection: inbound.perConnectionPerMin ?? 0,
      inboundPerMinutePerClinic: inbound.perTenantPerMin,
      maxBodyBytes: INTEGRATION_MAX_BODY_BYTES,
      maxPageSize: 100,
      idempotencyWindowHours: 24,
    },
    // Only the scopes a clinic can actually grant to a key (never the platform-only marketplace scope).
    scopes: [...TENANT_GRANTABLE_SCOPES],
    errors: Object.entries(ERROR_CODE_BY_STATUS).map(([status, code]) => ({
      status: Number(status),
      code,
    })),
    errorSchema: doc
      ? toSchemaNode(doc, {
          $ref: '#/components/schemas/IntegrationErrorResponseDto',
        })
      : { type: 'object' },
    inbound: {
      headers: {
        signature: INBOUND_HEADER.SIGNATURE,
        timestamp: INBOUND_HEADER.TIMESTAMP,
        eventId: INBOUND_HEADER.EVENT_ID,
        eventType: INBOUND_HEADER.EVENT_TYPE,
      },
      events: [...INBOUND_EVENTS],
      defaultScheme: DEFAULT_WEBHOOK_SIGNATURE_SCHEME,
      legacySchemes: [...LEGACY_WEBHOOK_SIGNATURE_SCHEMES],
      timestampToleranceSeconds: WEBHOOK_TIMESTAMP_TOLERANCE_SECONDS,
      maxToleranceSeconds: WEBHOOK_MAX_TOLERANCE_SECONDS,
      rejectionReasons: [
        INBOUND_REJECTION.EVENT_NOT_ALLOWED,
        INBOUND_REJECTION.UNSUPPORTED_EVENT,
        INBOUND_REJECTION.MISSING_EXTERNAL_ID,
        INBOUND_REJECTION.PROTECTED_FIELDS,
        INBOUND_REJECTION.MALFORMED,
        INBOUND_REJECTION.HEADER_BODY_MISMATCH,
        INBOUND_REJECTION.CONNECTION_INACTIVE,
      ],
      deliveryRetentionDays: INBOUND_EVENT_RETENTION_DAYS,
    },
    outbound: {
      events: [...WEBHOOK_EVENTS],
      headers: {
        id: WEBHOOK_HEADER.ID,
        originalId: WEBHOOK_HEADER.ORIGINAL_ID,
        event: WEBHOOK_HEADER.EVENT,
        timestamp: WEBHOOK_HEADER.TIMESTAMP,
        signature: WEBHOOK_HEADER.SIGNATURE,
        signatureV2: WEBHOOK_HEADER.SIGNATURE_V2,
      },
      maxAttempts: WEBHOOK_DELIVERY_DEFAULT_MAX_ATTEMPTS,
      backoffBaseSeconds: WEBHOOK_DELIVERY_DEFAULT_BACKOFF_MS / 1000,
      receiverTimeoutSeconds: WEBHOOK_DELIVERY_DEFAULT_TIMEOUT_MS / 1000,
    },
    appointmentHints: APPOINTMENT_HINTS,
  };
}

// ───────────────────────────── bundle ─────────────────────────────

/** Stable display order of groups; operations inside a group keep route order, reads before writes. */
const GROUP_ORDER = [
  'auth',
  'branches',
  'services',
  'staff',
  'customers',
  'appointments',
  'availability',
  'inbound',
];

export function buildDeveloperDocs(
  doc: OpenAPIObject,
  now: Date = new Date(),
): DeveloperDocsBundle {
  const operations: DocOperation[] = [];
  for (const [path, item] of Object.entries(doc.paths ?? {})) {
    for (const method of ['get', 'post'] as const) {
      const op = (item as Record<string, RawSchema | undefined>)[method];
      if (!op) continue;
      const built = operationFromOpenApi(doc, path, method, op);
      if (built) operations.push(built);
    }
  }
  operations.push(inboundOperation());

  const rank = (g: string) =>
    GROUP_ORDER.includes(g) ? GROUP_ORDER.indexOf(g) : GROUP_ORDER.length;
  const methodRank = (m: string) => (m === 'GET' ? 0 : 1);
  operations.sort(
    (a, b) =>
      rank(a.group) - rank(b.group) ||
      methodRank(a.method) - methodRank(b.method) ||
      a.path.split('{').length - b.path.split('{').length ||
      a.path.localeCompare(b.path),
  );

  return {
    version: 1,
    generatedAt: now.toISOString(),
    operations,
    reference: buildReference(doc),
  };
}

export { ID as EXAMPLE_IDS };
