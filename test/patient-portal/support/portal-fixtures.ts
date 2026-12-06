/**
 * Spec 022 (T080) — shared fixtures for the patient-portal scenario suite.
 *
 * `makeClinic` builds a bookable, APPROVED-listing clinic the same way `public-booking-flow.e2e-spec.ts`
 * does (direct inserts, never the API, so a clinic needs no staff login). `PatientClient` is a tiny
 * cookie-jar over supertest: the real cookies the BFF would forward (`zb_pat*`, `guest_token`,
 * `booking_session_id`, `zb_attr`), so every assertion is about what a browser would actually do.
 */
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { isValidPhoneNumber } from 'libphonenumber-js';

import { NoopSmsProvider } from '../../../src/modules/sms/providers/noop-sms.provider';
import { Tenant } from '../../../src/entities/SaaS-Core/Tenant';
import { TenantSetting } from '../../../src/entities/SaaS-Core/TenantSetting';
import { Branch } from '../../../src/entities/SaaS-Core/Branch';
import { City } from '../../../src/entities/System&Lookup/City';
import { Service } from '../../../src/entities/Services/Service';
import { ServicePrice } from '../../../src/entities/Services/ServicePrice';
import { StaffProfile } from '../../../src/entities/Staff/StaffProfile';
import { StaffSchedule } from '../../../src/entities/Staff/StaffSchedule';
import { User } from '../../../src/entities/Auth&RBAC/User';
import { TenantApprovalStatus } from '../../../src/entities/enums';
import { FreeAccessOverrideService } from '../../../src/modules/subscription-billing/free-access-override.service';
import { assignServices, PHYSICIAN_PROFILE } from '../../utils/medical-profile';
import type { E2eApp } from '../../utils/whatsapp-e2e-app';

export const API = '/api/v1';

export interface Clinic {
  tenantId: string;
  branchId: string;
  serviceId: string;
  staffId: string;
  staffUserId: string;
  cityId: string;
}

export const digits = (n: number): string =>
  randomUUID().replace(/\D/g, '').padEnd(n, '0').slice(0, n);

/** A fresh Saudi mobile number in E.164 (what the SMS sink is keyed by). */
export const newPhone = (): string => {
  for (;;) {
    const candidate = `+9665${['0', '3', '5', '9'][Math.floor(Math.random() * 4)]}${digits(7)}`;
    if (isValidPhoneNumber(candidate)) return candidate;
  }
};

export async function makeCity(e2e: E2eApp, suite: string): Promise<string> {
  const repo = e2e.dataSource.getRepository(City);
  const city = await repo.save(
    repo.create({ name_en: `Testville ${suite}`, name_ar: `مدينة ${suite}` }),
  );
  return city.id;
}

export async function makeClinic(
  e2e: E2eApp,
  label: string,
  suite: string,
  cityId: string,
  opts: { approvedListing?: boolean } = {},
): Promise<Clinic> {
  const ds = e2e.dataSource;
  const tenant = await ds.getRepository(Tenant).save(
    ds.getRepository(Tenant).create({
      name: `E2E ${label} ${suite}`,
      slug: `e2e-${label}-${suite}`,
      contact_email: `${label}-${suite}@example.test`,
      approval_status: TenantApprovalStatus.APPROVED,
      is_active: true,
    }),
  );
  await e2e.app.get(FreeAccessOverrideService).grant(tenant.id, {
    reason: `e2e ${suite}`,
    durationDays: null,
  });
  await ds.getRepository(TenantSetting).save(
    ds.getRepository(TenantSetting).create({
      tenant: { id: tenant.id } as Tenant,
      public_booking_enabled: true,
      payment_required: false,
      // The clinic's own opt-in to patient self-service (never on by default).
      self_cancellation_enabled: true,
    }),
  );
  if (opts.approvedListing !== false) {
    await ds.query(
      `INSERT INTO clinic_marketplace_listings (tenant_id, status, decided_at)
       VALUES ($1, 'APPROVED', now())
       ON CONFLICT (tenant_id) DO UPDATE SET status = 'APPROVED'`,
      [tenant.id],
    );
  }
  const branch = await ds.getRepository(Branch).save(
    ds.getRepository(Branch).create({
      tenant: { id: tenant.id } as Tenant,
      name: `${label} Main`,
      address: `1 ${label} Street`,
      city_id: cityId,
      is_active: true,
      timezone: 'Asia/Riyadh',
    }),
  );
  const service = await ds.getRepository(Service).save(
    ds.getRepository(Service).create({
      tenant: { id: tenant.id } as Tenant,
      name: `${label} Consultation`,
      public_slug: `consultation-${randomUUID().slice(0, 8)}`,
      duration_minutes: 30,
      base_price: 100,
      is_active: true,
    }),
  );
  await ds.getRepository(ServicePrice).save(
    ds.getRepository(ServicePrice).create({
      tenant: { id: tenant.id } as Tenant,
      service: { id: service.id } as Service,
      branch: { id: branch.id } as Branch,
      price: 250,
      is_active: true,
    }),
  );
  const user = await ds.getRepository(User).save(
    ds.getRepository(User).create({
      tenant: { id: tenant.id } as Tenant,
      email: `doctor-${label}-${suite}@example.test`,
      full_name: `Dr ${label}`,
      is_active: true,
    }),
  );
  const staff = await ds.getRepository(StaffProfile).save(
    ds.getRepository(StaffProfile).create({
      tenant: { id: tenant.id } as Tenant,
      user: { id: user.id } as User,
      public_slug: `dr-${randomUUID().slice(0, 12)}`,
      is_available_for_booking: true,
      ...PHYSICIAN_PROFILE,
    }),
  );
  for (let day = 0; day < 7; day += 1) {
    await ds.getRepository(StaffSchedule).save(
      ds.getRepository(StaffSchedule).create({
        tenant: { id: tenant.id } as Tenant,
        staff: { id: staff.id } as StaffProfile,
        branch: { id: branch.id } as Branch,
        day_of_week: day,
        start_time: '08:00:00',
        end_time: '20:00:00',
        is_active: true,
      }),
    );
  }
  // The clinic's explicit doctor↔service assignment — the public surfaces book nothing else.
  await assignServices(ds, tenant.id, staff.id, [service.id]);
  return {
    tenantId: tenant.id,
    branchId: branch.id,
    serviceId: service.id,
    staffId: staff.id,
    staffUserId: user.id,
    cityId,
  };
}

/** A minimal browser: keeps every cookie the server sets and sends them back. */
export class PatientClient {
  readonly jar = new Map<string, string>();
  lastSetCookies: string[] = [];

  constructor(private readonly server: Parameters<typeof request>[0]) {}

  private absorb(res: request.Response): void {
    const raw = (res.headers['set-cookie'] as unknown as string[] | undefined) ?? [];
    this.lastSetCookies = raw;
    for (const line of raw) {
      const [pair, ...attrs] = line.split(';');
      const eq = pair.indexOf('=');
      const name = pair.slice(0, eq).trim();
      const value = pair.slice(eq + 1).trim();
      const expired = attrs.some((a) => /^\s*max-age=0/i.test(a) || /^\s*expires=thu, 01 jan 1970/i.test(a));
      if (expired || value === '') this.jar.delete(name);
      else this.jar.set(name, value);
    }
  }

  private cookieHeader(): string {
    return [...this.jar].map(([k, v]) => `${k}=${v}`).join('; ');
  }

  async call(
    method: 'get' | 'post' | 'put' | 'patch' | 'delete',
    path: string,
    body?: unknown,
    opts: { csrf?: boolean; headers?: Record<string, string> } = {},
  ): Promise<request.Response> {
    let req = request(this.server)[method](`${API}${path}`);
    const cookie = this.cookieHeader();
    if (cookie) req = req.set('Cookie', cookie);
    // Browsers hand the readable `zb_pat_csrf` cookie to the app, which echoes it as a header.
    if (opts.csrf !== false && method !== 'get' && this.jar.has('zb_pat_csrf')) {
      req = req.set('X-CSRF-Token', this.jar.get('zb_pat_csrf')!);
    }
    for (const [k, v] of Object.entries(opts.headers ?? {})) req = req.set(k, v);
    const res = await (body === undefined ? req : req.send(body as object));
    this.absorb(res);
    return res;
  }

  get = (p: string, o?: { headers?: Record<string, string> }) => this.call('get', p, undefined, o);
  post = (p: string, b?: unknown, o?: { csrf?: boolean; headers?: Record<string, string> }) =>
    this.call('post', p, b ?? {}, o);
  put = (p: string, b?: unknown, o?: { csrf?: boolean }) => this.call('put', p, b ?? {}, o);
  patch = (p: string, b?: unknown, o?: { csrf?: boolean }) => this.call('patch', p, b ?? {}, o);
  del = (p: string, o?: { csrf?: boolean }) => this.call('delete', p, undefined, o);

  /** Walks the real two-step sign-in with the code the no-network SMS sink captured. */
  async signIn(phone: string): Promise<request.Response> {
    NoopSmsProvider.clearSink();
    const asked = await this.call('post', '/patient-auth/otp/request', { phone, locale: 'en' });
    if (asked.status !== 202) throw new Error(`otp/request ${asked.status}: ${JSON.stringify(asked.body)}`);
    const data = (asked.body.data ?? asked.body) as { challengeId: string };
    const body = NoopSmsProvider.lastMessageFor(phone) ?? '';
    const code = /\b(\d{6})\b/.exec(body)?.[1];
    if (!code) throw new Error(`no 6-digit code in the captured SMS to ${phone}`);
    return this.call('post', '/patient-auth/otp/verify', { challengeId: data.challengeId, code });
  }
}

/** Unwraps the `{ success, data }` envelope. */
export const data = <T = Record<string, any>>(res: request.Response): T =>
  ((res.body as { data?: T }).data ?? res.body) as T;

/** Walks the anonymous selection endpoints up to a chosen slot, on this client's cookies. */
export async function selectSlot(
  client: PatientClient,
  clinic: Clinic,
  startAtIso: string,
  opts: { anyDoctor?: boolean } = {},
): Promise<void> {
  const steps: Array<[string, unknown]> = [
    ['/public/booking/select/clinic', { clinicId: clinic.tenantId }],
    ['/public/booking/select/branch', { branchId: clinic.branchId }],
    ['/public/booking/select/service', { serviceIds: [clinic.serviceId] }],
    [
      '/public/booking/select/doctor',
      opts.anyDoctor ? { any: true } : { staffId: clinic.staffId },
    ],
    ['/public/booking/select/slot', { startAt: startAtIso }],
  ];
  for (const [path, body] of steps) {
    const res = await client.post(path, body);
    // select/branch is refused only when the branch is auto-selected; every other step must be 200.
    if (res.status !== 200 && !(path.endsWith('/branch') && res.status === 409)) {
      throw new Error(`${path} -> ${res.status} ${JSON.stringify(res.body)}`);
    }
  }
}
