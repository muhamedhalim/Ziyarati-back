/**
 * Wire contract of `GET /api/v1/platform/developer-docs` — the in-app developer
 * documentation for the Integration API.
 *
 * Everything here is DERIVED from the running code (the generated OpenAPI
 * document for the integration controllers plus the constants the runtime
 * enforces). Nothing in it is hand-maintained prose: titles, purposes and the
 * step-by-step guide are presentation and live (translated) in the dashboard.
 * The frontend keeps a structural mirror of these types in
 * `features/clinic/developer-docs.ts`.
 */

export interface DocSchemaNode {
  type: string;
  format?: string;
  description?: string;
  nullable?: boolean;
  enum?: (string | number)[];
  example?: unknown;
  default?: unknown;
  minimum?: number;
  maximum?: number;
  items?: DocSchemaNode;
  properties?: DocSchemaProperty[];
}

export interface DocSchemaProperty extends DocSchemaNode {
  name: string;
  required: boolean;
}

export interface DocParameter {
  name: string;
  in: 'query' | 'path' | 'header';
  required: boolean;
  description?: string;
  schema: DocSchemaNode;
}

export interface DocResponse {
  status: number;
  description: string;
  schema?: DocSchemaNode;
  example?: unknown;
}

/** A validation rule the backend actually enforces on a field (from class-validator metadata). */
export interface DocFieldRule {
  rule: string;
  args?: unknown[];
}

/** One writable field of an upsert `data` object. */
export interface DocField {
  name: string;
  /** Required when the record is first created (no `@IsOptional` on the domain DTO). */
  required: boolean;
  type: string;
  format?: string;
  description?: string;
  example?: unknown;
  enum?: (string | number)[];
  rules: DocFieldRule[];
}

export type DocAuthKind = 'api_key' | 'hmac_signature';

export interface DocOperation {
  /** Stable slug, e.g. `get-integrations-services-id`. */
  id: string;
  /** Group key derived from the route: auth | branches | services | staff | customers | appointments | availability | inbound. */
  group: string;
  kind: 'rest' | 'inbound-webhook';
  method: 'GET' | 'POST';
  /** Full path including the global prefix, e.g. `/api/v1/integrations/services/{id}`. */
  path: string;
  summary: string;
  description: string;
  auth: {
    kind: DocAuthKind;
    /** ALL of these scopes are required. */
    scopesAll: string[];
    /** ANY ONE of these scopes is enough. */
    scopesAny: string[];
  };
  parameters: DocParameter[];
  body?: {
    contentType: 'application/json';
    schema: DocSchemaNode;
    example?: unknown;
    /** Upsert only: the writable `data` fields for this resource, with the rules the domain DTO enforces. */
    dataFields?: DocField[];
    /** Upsert only: the resource this endpoint writes. */
    resource?: string;
  };
  responses: DocResponse[];
}

export interface DeveloperDocsReference {
  apiPrefix: string;
  limits: {
    readPerMinutePerKey: number;
    writePerMinutePerKey: number;
    writePerMinutePerClinic: number;
    inboundPerMinutePerConnection: number;
    inboundPerMinutePerClinic: number;
    maxBodyBytes: number;
    maxPageSize: number;
    idempotencyWindowHours: number;
  };
  scopes: string[];
  errors: { status: number; code: string }[];
  /** The ONE body shape every error response shares (described once instead of per status). */
  errorSchema: DocSchemaNode;
  inbound: {
    headers: {
      signature: string;
      timestamp: string;
      eventId: string;
      eventType: string;
    };
    events: string[];
    defaultScheme: string;
    legacySchemes: string[];
    timestampToleranceSeconds: number;
    maxToleranceSeconds: number;
    rejectionReasons: string[];
    deliveryRetentionDays: number;
  };
  outbound: {
    events: string[];
    headers: {
      id: string;
      originalId: string;
      event: string;
      timestamp: string;
      signature: string;
      signatureV2: string;
    };
    maxAttempts: number;
    backoffBaseSeconds: number;
    receiverTimeoutSeconds: number;
  };
  /** Writable appointment hints that are not columns (`*ExternalId`, `action`, `reason`). */
  appointmentHints: string[];
}

export interface DeveloperDocsBundle {
  version: 1;
  generatedAt: string;
  operations: DocOperation[];
  reference: DeveloperDocsReference;
}
