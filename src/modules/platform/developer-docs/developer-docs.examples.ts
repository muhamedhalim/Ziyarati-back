/**
 * Worked examples for the developer documentation, keyed by `"<METHOD> <route>"`
 * where the route has no `/api/v1` prefix and uses the OpenAPI `{param}` form.
 *
 * All values are obviously fictional (placeholder uuids, example.com, a
 * fictional clinic). `developer-docs.builder.spec.ts` proves they stay true:
 * every request body is run through the real `UpsertRecordDto` and the
 * write pipeline's allow-list, and every response example is compared key-for-key
 * with what the real mapper returns.
 */

export const ID = {
  connection: '3f1c2d4e-5a6b-4c7d-8e9f-0a1b2c3d4e5f',
  service: '7b1e9c20-1d44-4f0a-9a52-6c1d2e3f4a5b',
  category: '2a9d7e10-3b45-4c6d-8e7f-9a0b1c2d3e4f',
  staff: '5d6e7f80-9a1b-4c2d-8e3f-4a5b6c7d8e9f',
  customer: '9e8d7c6b-5a49-4382-9170-6f5e4d3c2b1a',
  branch: '1b2c3d4e-5f60-4718-8293-a4b5c6d7e8f9',
  appointment: '6a7b8c9d-0e1f-4a2b-8c3d-4e5f6a7b8c9d',
  key: '0c1d2e3f-4a5b-4c6d-8e7f-8091a2b3c4d5',
} as const;

const TS = '2026-10-01T08:00:00.000Z';

export const SERVICE_EXAMPLE = {
  id: ID.service,
  name: 'Initial consultation',
  description: 'First visit and assessment.',
  durationMinutes: 30,
  pricingType: 'FIXED',
  basePrice: 250,
  isActive: true,
  categoryId: ID.category,
  categoryName: 'Consultations',
  createdAt: TS,
  updatedAt: null,
};
export const BRANCH_EXAMPLE = {
  id: ID.branch,
  name: 'Riyadh - Olaya',
  timezone: 'Asia/Riyadh',
  isActive: true,
};
export const STAFF_EXAMPLE = {
  id: ID.staff,
  fullName: 'Dr. Huda Salem',
  title: 'Consultant',
  professionalTitle: 'CONSULTANT',
  bio: null,
  isAvailableForBooking: true,
  createdAt: TS,
};
export const CUSTOMER_EXAMPLE = {
  id: ID.customer,
  fullName: 'Amal Khan',
  phone: '+966500000001',
  email: 'amal@example.com',
  isActive: true,
  createdAt: TS,
  updatedAt: null,
};
export const APPOINTMENT_EXAMPLE = {
  id: ID.appointment,
  startAt: '2026-11-20T09:00:00.000Z',
  endAt: '2026-11-20T09:30:00.000Z',
  status: 'CONFIRMED',
  source: 'PLATFORM',
  branchId: ID.branch,
  staffId: ID.staff,
  customerId: ID.customer,
  createdAt: '2026-11-01T08:00:00.000Z',
  updatedAt: null,
};
export const ME_EXAMPLE = {
  keyId: ID.key,
  keyPrefix: 'zk_AbCdEfGh',
  name: 'PMS connector',
  tenantName: 'Example Clinic',
  scopes: ['integration.services.read', 'integration.customers.write'],
  expiresAt: '2027-10-01T00:00:00.000Z',
  lastUsedAt: null,
};
export const DAY_WINDOWS_EXAMPLE = {
  date: '2026-11-20',
  branchId: ID.branch,
  staffId: ID.staff,
  timezone: 'Asia/Riyadh',
  available: true,
  shifts: [
    {
      startTime: '09:00',
      endTime: '16:30',
      windows: [{ startTime: '09:00', endTime: '16:30' }],
    },
  ],
  windows: [
    { startTime: '09:00', endTime: '12:00' },
    { startTime: '13:00', endTime: '16:30' },
  ],
};

const page = (item: unknown) => ({
  data: [item],
  total: 1,
  page: 1,
  limit: 20,
});
const upsertResult = (
  outcome: string,
  internalId: string,
  externalId: string,
  changedFields?: string[],
) => ({
  outcome,
  externalId,
  internalId,
  ...(changedFields ? { changedFields } : {}),
});

/** Successful (200) response bodies. */
export const RESPONSE_EXAMPLES: Record<string, unknown> = {
  'GET /integrations/me': ME_EXAMPLE,
  'GET /integrations/branches': page(BRANCH_EXAMPLE),
  'GET /integrations/branches/{id}': BRANCH_EXAMPLE,
  'GET /integrations/services': page(SERVICE_EXAMPLE),
  'GET /integrations/services/{id}': SERVICE_EXAMPLE,
  'GET /integrations/staff': page(STAFF_EXAMPLE),
  'GET /integrations/staff/{id}': STAFF_EXAMPLE,
  'GET /integrations/customers': page(CUSTOMER_EXAMPLE),
  'GET /integrations/customers/{id}': CUSTOMER_EXAMPLE,
  'GET /integrations/appointments': page(APPOINTMENT_EXAMPLE),
  'GET /integrations/appointments/{id}': APPOINTMENT_EXAMPLE,
  'GET /integrations/availability': DAY_WINDOWS_EXAMPLE,
  'POST /integrations/customers/upsert': upsertResult(
    'created',
    ID.customer,
    'PMS-1042',
    ['full_name', 'phone'],
  ),
  'POST /integrations/services/upsert': upsertResult(
    'updated',
    ID.service,
    'SVC-7',
    ['basePrice'],
  ),
  'POST /integrations/staff/upsert': upsertResult('linked', ID.staff, 'DR-12', [
    'professionalTitle',
  ]),
  'POST /integrations/appointments/upsert': upsertResult(
    'created',
    ID.appointment,
    'APT-5531',
    ['startAt', 'endAt'],
  ),
};

/** Request bodies of the upsert endpoints. */
export const REQUEST_EXAMPLES: Record<string, unknown> = {
  'POST /integrations/customers/upsert': {
    connectionId: ID.connection,
    externalId: 'PMS-1042',
    data: {
      full_name: 'Amal Khan',
      phone: '+966500000001',
      email: 'amal@example.com',
    },
  },
  'POST /integrations/services/upsert': {
    connectionId: ID.connection,
    externalId: 'SVC-7',
    data: {
      name: 'Initial consultation',
      durationMinutes: 30,
      pricingType: 'FIXED',
      basePrice: 250,
    },
  },
  'POST /integrations/staff/upsert': {
    connectionId: ID.connection,
    externalId: 'DR-12',
    data: { professionalTitle: 'CONSULTANT', isAvailableForBooking: true },
  },
  'POST /integrations/appointments/upsert': {
    connectionId: ID.connection,
    externalId: 'APT-5531',
    data: {
      branchId: ID.branch,
      startAt: '2026-11-20T09:00:00+03:00',
      customerExternalId: 'PMS-1042',
      staffExternalId: 'DR-12',
      serviceExternalIds: ['SVC-7'],
    },
  },
};

/** Example inbound event bodies, by event type. */
export const INBOUND_BODY_EXAMPLE = {
  externalId: 'PMS-1042',
  data: { full_name: 'Amal Khan', phone: '+966500000001' },
};

/** Example error messages per status; the `code` comes from the runtime's own status→code table. */
export const ERROR_MESSAGE_EXAMPLE: Record<number, string> = {
  400: 'Validation failed',
  401: 'Unauthorized',
  403: 'Forbidden',
  404: 'Not found',
  409: 'The platform record has changed since this integration last wrote it',
  413: 'Request body too large',
  422: 'Unprocessable entity',
  429: 'Too many requests',
  503: 'Service temporarily unavailable',
};
