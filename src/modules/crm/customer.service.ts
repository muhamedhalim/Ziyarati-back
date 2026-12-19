import { FieldEncryptionService } from '../../common/crypto/field-encryption.service';
import { Injectable, Optional } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import {
  Brackets,
  EntityManager,
  FindOptionsWhere,
  ILike,
  In,
  Raw,
  Repository,
} from 'typeorm';

import { Customer } from '../../entities/CRM/Customer';
import { Tenant } from '../../entities/SaaS-Core/Tenant';
import { AppError, ErrorCode } from '../../common/errors';
import {
  isSamePhone,
  phoneDigits,
  phoneSearchDigits,
  toE164,
} from '../../common/utils/phone.util';
import { containsPattern } from '../../common/utils/like.util';
import {
  StaffScopeService,
  type PatientReadScope,
} from '../../core/staff-scope/staff-scope.service';
import { Appointment } from '../../entities/Calendar&Appointments/Appointment';

import { CreateCustomerDto } from './dto/create-customer.dto';
import { UpdateCustomerDto } from './dto/update-customer.dto';
import { QueryCustomersDto } from './dto/query-customers.dto';
import { SearchCustomersDto } from './dto/search-customers.dto';
import { UsageService } from '../subscription-billing/usage.service';
import { ActivityAuditService } from '../activity-log/activity-audit.service';
import { countResource } from '../subscription-billing/resource-counts';
import { normalizePersonName } from '../../common/utils/person-name.util';
import type { IdentityDocumentType } from '../../common/validators/identity-document';

/** How a consent change reached us — recorded with the date, never inferred later. */
export type ConsentSource =
  | 'staff'
  | 'import'
  | 'integration'
  | 'inbound_keyword'
  | 'unsubscribe_link'
  /** Spec 022 (T054): the patient's own choice in their ZiyaraBooking account. */
  | 'patient_portal';

/** Who/what made a write, for the consent trail. */
export interface CustomerWriteContext {
  actorUserId?: string;
  source?: ConsentSource;
  /**
   * SUB-15: skip the plan's `max_customers` refusal. Set ONLY by the bot-driven
   * booking flows (public AI / WhatsApp), where refusing would turn a billing
   * limit into a lost appointment for a patient already talking to the clinic.
   * The row is still created and counted; the dashboard shows the overage.
   */
  allowOverPlanCap?: boolean;
}

export const CUSTOMER_CONSENT_AUDIT_ACTION = 'customer.consent.changed';

/**
 * Canonical E.164 for a phone about to be stored. The HTTP DTOs already
 * normalise, but Excel import, the integration API and the AI booking tool
 * validate a transformed copy and then hand the RAW row to this service - this
 * is the single choke point that keeps what is persisted canonical. Anything
 * unparseable is returned untouched (never repaired or truncated).
 */
const canonicalPhone = (phone: string): string => toE164(phone) ?? phone;

const PG_UNIQUE_VIOLATION = '23505';

/** How many same-phone rows are compared by name when a public booking arrives. */
const SAME_PHONE_LOOKUP_LIMIT = 20;

/**
 * The ONLY `UpdateCustomerDto` fields a provider (a doctor holding
 * `crm.customers.update_own` without `crm.customers.manage`) may change on a
 * patient they treat — contact and demographic details, plus the chronic-disease
 * intake answer. Everything else still needs `crm.customers.manage`:
 *   - `is_active`            deactivates the record
 *   - `marketing_opt_in`     a consent flag
 *   - `source`               attribution
 *   - `national_id`          the sole hard identity key
 *   - `whatsapp_id`/`_name`  the messaging identity the bot/inbox matches on
 *   - `has_health_insurance` drives the AI booking payment-link decision, i.e.
 *                            billing-adjacent
 * An explicit allow-list (not a deny-list) so a field added to the DTO later is
 * refused for providers until someone decides it is safe.
 */
export const PROVIDER_EDITABLE_CUSTOMER_FIELDS: ReadonlySet<string> = new Set([
  'full_name',
  'phone',
  'email',
  'gender',
  'date_of_birth',
  'preferred_locale',
  'has_chronic_diseases',
  'chronic_diseases',
]);

/**
 * Customers — the core CRM aggregate root.
 *
 * Tenant isolation: `customers` is tenant-scoped via the `tenant` relation; every
 * query filters `where: { tenant: { id: tenantId } }` and the tenant always comes
 * from TenantContext (never from input). Supports soft delete (`deleted_at`).
 *
 * Schema notes: `phone` and `email` are both NOT-NULL. `phone` is deliberately
 * NOT unique — multiple customers may legitimately share one (e.g. a shared
 * household line). `email` is unique PER TENANT among LIVE rows (FND-040/M-01 —
 * email was globally unique before; two tenants can now legitimately share a
 * customer's email) and enforced by the DB constraint alone (mapped to 409 by
 * `typeorm-error.mapper.ts`) — deliberately not pre-checked here, to avoid any
 * cross-tenant read. `national_id` is the sole hard identity key: optional, but
 * unique per tenant among LIVE rows when provided, pre-checked below for a
 * friendly 409. "Among LIVE rows" means a soft-deleted customer's email/
 * national_id is freed up for reuse — see
 * migration CrmCustomerSoftDeleteAwareUniqueness1730059000000.
 */
@Injectable()
export class CustomerService {
  constructor(
    @InjectRepository(Customer)
    private readonly customers: Repository<Customer>,
    private readonly usage: UsageService,
    private readonly staffScope: StaffScopeService,
    // Optional: records consent changes. Built without it, consent is still
    // stamped on the row, just not written to the activity trail.
    @Optional() private readonly audit?: ActivityAuditService,
    // F-20: encrypts national_id and computes its blind index. Absent in narrow unit setups.
    @Optional() private readonly fieldCrypto?: FieldEncryptionService,
  ) {}

  async create(
    tenantId: string,
    dto: CreateCustomerDto,
    ctx: CustomerWriteContext = {},
  ): Promise<Customer> {
    // `max_customers` is a real plan cap and this is the deliberate "add a
    // patient" action, so it is the right place to refuse (enforced below, atomic
    // with the insert). Deliberately NOT applied to `findOrCreateForBooking`:
    // refusing there would abort a booking for a patient already mid-conversation
    // with the clinic, turning a billing limit into a lost appointment. Scoped to
    // CRM via `RESOURCE_LIMIT_FEATURE`, so a tenant running on a super-admin
    // grant (no plan, `UNMETERED_BY_PLAN`) passes rather than 404ing.
    if (dto.national_id) {
      await this.assertNationalIdUnique(tenantId, dto.national_id);
    }
    const customer = this.customers.create({
      tenant: { id: tenantId } as Tenant,
      full_name: dto.full_name,
      phone: canonicalPhone(dto.phone),
      email: dto.email,
      whatsapp_id: dto.whatsapp_id,
      whatsapp_name: dto.whatsapp_name,
      gender: dto.gender,
      date_of_birth: dto.date_of_birth
        ? new Date(dto.date_of_birth)
        : undefined,
      national_id: dto.national_id,
      national_id_bidx:
        this.fieldCrypto?.blindIndex(tenantId, dto.national_id) ?? null,
      source: dto.source,
      marketing_opt_in: dto.marketing_opt_in ?? false,
      is_active: dto.is_active ?? true,
      preferred_locale: dto.preferred_locale,
      has_chronic_diseases: dto.has_chronic_diseases ?? false,
      chronic_diseases: dto.chronic_diseases,
      has_health_insurance: dto.has_health_insurance,
    });
    this.applyChronicDiseasesRule(customer);
    // Consent given at creation is stamped with when and how, like any later change.
    if (customer.marketing_opt_in) {
      customer.marketing_opt_in_at = new Date();
      customer.marketing_opt_in_source = ctx.source ?? 'staff';
    }
    // CRM-DUP-01 — the same identity rule the booking flows use: one phone
    // may carry several patients (a household line), but the same phone AND
    // the same name is the same patient, and a second record for them is
    // refused with a pointer to the first. Check and insert run under a lock
    // keyed on (tenant, phone digits), so two concurrent "Add patient" clicks
    // cannot both pass the check.
    // BAO-06: the plan cap is checked UNDER a per-tenant lock and the insert
    // happens in the same transaction, so N concurrent "Add patient" requests
    // cannot all see room for one more. Lock order is always tenant, then the
    // identity lock (the booking flow takes only the latter).
    const saved = await this.usage.withCountCap(
      tenantId,
      ctx.allowOverPlanCap ? [] : [{ resource: 'customers' }],
      // The one counting rule (resource-counts.ts) the usage dashboards read too.
      (manager) => countResource(manager, tenantId, 'customers'),
      (manager) =>
        this.withPatientIdentityLock(
          tenantId,
          dto.phone,
          async (repo) => {
            await this.assertNotSamePatient(
              repo,
              tenantId,
              dto.phone,
              dto.full_name,
            );
            return repo.save(customer);
          },
          manager,
        ),
    );
    if (saved.marketing_opt_in) {
      await this.auditConsent(
        tenantId,
        saved.id,
        false,
        true,
        ctx.source ?? 'staff',
        ctx.actorUserId,
      );
    }
    return saved;
  }

  /**
   * Find-or-create the patient for a bot-driven booking, INSIDE `tenantId`.
   *
   * Promoted here from `WhatsappInboundAiService.findOrCreateCustomer` so the
   * public AI flow and the WhatsApp flow share one implementation instead of
   * growing a second, subtly different one.
   *
   * Tenant isolation is structural rather than conventional: every lookup here
   * is scoped `where: { tenant: { id: tenantId }, phone }`, so the SAME person
   * booking at two clinics necessarily gets two independent rows. Neither
   * clinic can see the other's — including notes, chronic diseases and
   * insurance status, which hang off the customer row.
   *
   * F-19 — identity is NOT decided by the phone number alone. This runs for an
   * anonymous visitor, and nobody has proved the number is theirs: matching on it
   * used to attach the booking to whichever patient owned it and silently throw
   * the supplied name away, so anyone could put an appointment on a stranger's
   * record (and a parent booking a child on their own number overwrote the child
   * with the parent). An existing record is reused only when the phone AND the
   * name match. Anything else gets a record of its own — `phone` is deliberately
   * NOT unique, a shared household line is a supported case — and an existing
   * patient's record is never touched. What this still cannot do is prove the
   * person IS that patient: someone who knows both the number and the exact name
   * can still land on that record. Closing that needs a verification step (a code
   * sent to the number), which this path does not have.
   *
   * `email` is optional: when the patient doesn't give one it is stored as NULL
   * (no placeholder address is minted). A supplied address that already belongs
   * to another record is not attached to this one either — the booking proceeds
   * with no email instead. The `23505` retry closes the race where two concurrent
   * turns both miss the lookup and both insert.
   */
  async findOrCreateForBooking(
    tenantId: string,
    input: { fullName?: string; phone: string; email?: string },
  ): Promise<Customer> {
    const phone = canonicalPhone(input.phone.trim());

    const findSamePerson = (): Promise<Customer | undefined> =>
      this.findSamePatient(this.customers, tenantId, phone, input.fullName);

    const existing = await findSamePerson();
    if (existing) return existing;

    const createWith = (email?: string) =>
      this.create(
        tenantId,
        {
          full_name: input.fullName,
          phone,
          email,
          source: 'public_ai',
        } as CreateCustomerDto,
        // The public booking link is unauthenticated: the plan's patient cap applies
        // to it like any other new patient. An EXISTING patient is still found above
        // and booked normally.
        {},
      );

    // No address supplied => the column stays NULL (it is nullable, and NULLs
    // are distinct in the tenant-scoped unique index).
    const supplied = input.email?.trim() || undefined;
    try {
      return await createWith(supplied);
    } catch (err) {
      // A plan cap is a real refusal, not a race: never retried or swallowed.
      if (
        err instanceof AppError &&
        err.code === ErrorCode.USAGE_LIMIT_EXCEEDED
      ) {
        throw err;
      }
      // Concurrent insert won the race — re-read rather than failing the booking.
      const raced = await findSamePerson();
      if (raced) return raced;
      // The address the visitor typed belongs to a record that is not this person's
      // (or was just taken): book without one rather than fail, or attach.
      if (supplied) return createWith(undefined);
      throw err;
    }
  }

  /**
   * Spec 022 (T052, contract `public-booking-v2.md` §2) — the clinic record for a family member a
   * verified patient books for. Clinic-side only; the account link is the caller's.
   *
   *   1. the dependant's identity document already belongs to a live patient of this clinic
   *      (tenant-scoped, through the blind index when encryption is on) → that record;
   *   2. else the household rule {@link findOrCreateForBooking} uses: the guardian's phone and the
   *      dependant's name → that record;
   *   3. else a new record with the dependant's name, date of birth, gender and document, on the
   *      guardian's phone (the number that receives the clinic's messages). Like every public
   *      booking the plan's patient cap applies.
   *
   * An existing record is never modified (it belongs to the clinic). A concurrent insert is
   * re-read rather than failing the booking.
   */
  async findOrCreateDependentCustomer(
    tenantId: string,
    dependent: {
      fullName: string;
      dateOfBirth?: string | null;
      gender?: string | null;
      nationalId?: string | null;
      nationalIdType?: IdentityDocumentType | null;
    },
    guardianPhone: string,
  ): Promise<Customer> {
    const phone = canonicalPhone(guardianPhone.trim());
    const nationalId = dependent.nationalId?.trim() || null;

    const findExisting = async (): Promise<Customer | undefined> => {
      if (nationalId) {
        const [id] = await this.liveIdsByNationalId(tenantId, nationalId);
        if (id) {
          const byDocument = await this.customers.findOne({
            where: { id, tenant: { id: tenantId } },
          });
          if (byDocument) return byDocument;
        }
      }
      return this.findSamePatient(
        this.customers,
        tenantId,
        phone,
        dependent.fullName,
      );
    };

    const existing = await findExisting();
    if (existing) return existing;

    try {
      return await this.createWithDocument(
        tenantId,
        {
          full_name: dependent.fullName,
          phone,
          gender: dependent.gender ?? undefined,
          date_of_birth: dependent.dateOfBirth ?? undefined,
          national_id: nationalId ?? undefined,
          source: 'public_ai',
        } as CreateCustomerDto,
        dependent.nationalIdType,
      );
    } catch (err) {
      if (
        err instanceof AppError &&
        err.code === ErrorCode.USAGE_LIMIT_EXCEEDED
      ) {
        throw err;
      }
      const raced = await findExisting();
      if (raced) return raced;
      throw err;
    }
  }

  /** {@link create}, plus the document type that travels with the number (ZATCA treats a citizen's invoice differently). */
  private async createWithDocument(
    tenantId: string,
    dto: CreateCustomerDto,
    type?: IdentityDocumentType | null,
  ): Promise<Customer> {
    const created = await this.create(tenantId, dto, {});
    if (dto.national_id && type) {
      await this.customers.update(
        { id: created.id },
        { national_id_type: type },
      );
      created.national_id_type = type;
    }
    return created;
  }

  /**
   * The clinic record for a website-assistant booking, where the visitor gives a
   * name and a National ID / Iqama instead of a mobile number.
   *
   * The visitor is anonymous and nothing proves the number is theirs, so F-19's
   * rule stands ({@link findOrCreateForBooking}): an existing record is used
   * only when a second detail agrees with it, and is never changed here.
   *   1. the document AND the name match a live patient → that record;
   *   2. else, when a phone was volunteered, phone AND name match → that record;
   *   3. else a new record, holding the document unless another patient already
   *      does (it is unique per clinic).
   * `identityOnRecord: false` means the number could not be put on the returned
   * record; the caller leaves staff a note to check it. The visitor is never
   * told, because that would reveal that the number belongs to a patient here.
   *
   * With no phone the column is stored empty (it is NOT NULL): the clinic then
   * has no number to message or call, exactly as the sweeps already expect.
   *
   * `phoneVerified` — the phone is the OTP-verified number of the signed-in
   * account, not something typed in the chat. It then counts as a second detail:
   * document AND phone match → that record, however the name is spelled. Two
   * gaps may be filled, never overwritten: the number on a record an earlier
   * anonymous booking left without one, and the document on the record matched
   * by this phone and name. `phoneOnRecord` says whether the record carries it.
   */
  async findOrCreateForBookingByIdentity(
    tenantId: string,
    input: {
      fullName: string;
      identity: { type: IdentityDocumentType; number: string };
      phone?: string;
      phoneVerified?: boolean;
      email?: string;
    },
  ): Promise<{
    customer: Customer;
    identityOnRecord: boolean;
    phoneOnRecord: boolean;
  }> {
    const { number, type } = input.identity;
    const phone = input.phone?.trim() ? canonicalPhone(input.phone.trim()) : '';
    const verified = input.phoneVerified === true && phone !== '';

    const settle = async (found: {
      customer: Customer;
      identityOnRecord: boolean;
    }) => {
      const { customer } = found;
      let { identityOnRecord } = found;
      if (verified && !customer.phone && customer.source === 'public_ai') {
        await this.customers.update(
          { id: customer.id, tenant: { id: tenantId }, phone: '' },
          { phone },
        );
        customer.phone = phone;
      }
      if (verified && !identityOnRecord) {
        identityOnRecord = await this.saveBookingIdentity(
          tenantId,
          customer.id,
          input.identity,
        );
      }
      return {
        customer,
        identityOnRecord,
        phoneOnRecord: isSamePhone(customer.phone, phone),
      };
    };

    const look = async (): Promise<{
      match?: { customer: Customer; identityOnRecord: boolean };
      heldByAnother: boolean;
    }> => {
      const [id] = await this.liveIdsByNationalId(tenantId, number);
      const holder = id
        ? await this.customers.findOne({
            where: { id, tenant: { id: tenantId } },
          })
        : null;
      const wanted = normalizePersonName(input.fullName);
      if (
        holder &&
        ((wanted && normalizePersonName(holder.full_name) === wanted) ||
          (verified && isSamePhone(holder.phone, phone)))
      ) {
        return {
          match: { customer: holder, identityOnRecord: true },
          heldByAnother: false,
        };
      }
      const same = await this.findSamePatient(
        this.customers,
        tenantId,
        phone,
        input.fullName,
      );
      return {
        ...(same ? { match: { customer: same, identityOnRecord: false } } : {}),
        heldByAnother: !!holder,
      };
    };

    const create = async (heldByAnother: boolean, email?: string) => ({
      customer: await this.createWithDocument(
        tenantId,
        {
          full_name: input.fullName,
          phone,
          email,
          national_id: heldByAnother ? undefined : number,
          source: 'public_ai',
        } as CreateCustomerDto,
        type,
      ),
      identityOnRecord: !heldByAnother,
    });

    const first = await look();
    if (first.match) return settle(first.match);
    const email = input.email?.trim() || undefined;
    try {
      return await settle(await create(first.heldByAnother, email));
    } catch (err) {
      // A plan cap is a real refusal, not a race: never retried or swallowed.
      if (
        err instanceof AppError &&
        err.code === ErrorCode.USAGE_LIMIT_EXCEEDED
      ) {
        throw err;
      }
      // A concurrent booking inserted this person or took the number meanwhile…
      const raced = await look();
      if (raced.match) return settle(raced.match);
      // …or the email belongs to somebody else: book without it, as by phone.
      if (email || raced.heldByAnother !== first.heldByAnother) {
        return settle(await create(raced.heldByAnother));
      }
      throw err;
    }
  }

  /**
   * Which clinic record a WhatsApp booking belongs on, once the patient gave
   * their ID. `boundCustomerId` is the record their chat is bound to: often one
   * the first message created, while the clinic already has this person's file.
   *
   *   1. the bound record holds this document, or no other live patient does
   *      (it is then saved there) → the bound record;
   *   2. another patient holds it and a second detail agrees → THEIR record, so
   *      the visit does not land on a duplicate:
   *        - `whatsappPhone` (the number Meta delivered the message from, never
   *          typed) is the phone on that record, or
   *        - the two records carry the same name;
   *   3. otherwise → the bound record, without the document (staff get a note).
   *
   * `rebind` — the chat itself may move to the record: only for a proven phone
   * match, and never when the bound record is an identified person of its own (a
   * household sharing one number). A name match alone books, but gives the chat
   * no access to that patient's appointments. `trusted` — the record is this
   * person's beyond a typed claim, so booking answers may be saved on it.
   */
  async resolveWhatsappBookingPatient(
    tenantId: string,
    boundCustomerId: string,
    identity: { type: IdentityDocumentType; number: string },
    whatsappPhone?: string,
  ): Promise<{
    customerId: string;
    identityOnRecord: boolean;
    phoneOnRecord: boolean;
    rebind: boolean;
    trusted: boolean;
  }> {
    const bound = await this.findOneOrThrow(tenantId, boundCustomerId);
    const onBound = async () => ({
      customerId: bound.id,
      identityOnRecord: await this.saveBookingIdentity(
        tenantId,
        bound.id,
        identity,
      ),
      phoneOnRecord: true,
      rebind: false,
      trusted: true,
    });
    if (bound.national_id === identity.number) return onBound();

    const [holderId] = (
      await this.liveIdsByNationalId(tenantId, identity.number)
    ).filter((id) => id !== bound.id);
    if (!holderId) return onBound();

    const holder = await this.findOneOrThrow(tenantId, holderId);
    const samePhone =
      !!whatsappPhone && isSamePhone(holder.phone, whatsappPhone);
    const name = normalizePersonName(bound.full_name);
    const sameName =
      !!name && normalizePersonName(holder.full_name) === name;
    if (!samePhone && !sameName) return onBound();
    return {
      customerId: holder.id,
      identityOnRecord: true,
      phoneOnRecord: samePhone,
      rebind: samePhone && !bound.national_id,
      trusted: samePhone,
    };
  }

  /**
   * Saves the ID a WhatsApp patient gave on the record bound to their own
   * number. Fills an empty field only: a document already on file, or one that
   * another patient of the clinic holds, is left as it is. Returns whether the
   * record holds exactly this number afterwards.
   */
  async saveBookingIdentity(
    tenantId: string,
    customerId: string,
    identity: { type: IdentityDocumentType; number: string },
  ): Promise<boolean> {
    const customer = await this.findOneOrThrow(tenantId, customerId);
    if (customer.national_id) return customer.national_id === identity.number;
    if (
      (await this.liveIdsByNationalId(tenantId, identity.number)).some(
        (id) => id !== customerId,
      )
    ) {
      return false;
    }
    try {
      await this.applyUpdate(tenantId, customerId, customer, {
        national_id: identity.number,
        national_id_type: identity.type,
      } as UpdateCustomerDto);
      return true;
    } catch (err) {
      // The unique index decides a race for the same number.
      if ((err as { code?: string })?.code === PG_UNIQUE_VIOLATION) return false;
      throw err;
    }
  }

  async update(
    tenantId: string,
    id: string,
    dto: UpdateCustomerDto,
    ctx: CustomerWriteContext = {},
  ): Promise<Customer> {
    const customer = await this.findOneOrThrow(tenantId, id);
    return this.applyUpdate(tenantId, id, customer, dto, ctx);
  }

  /**
   * Edit path for a provider holding `crm.customers.update_own` but NOT
   * `crm.customers.manage` (the doctor). Reached only from the controller,
   * which sends `manage` holders (and the integration API) through
   * {@link update} unchanged.
   *
   *   1. the customer must exist in THIS tenant (404 otherwise — a foreign
   *      tenant's id is indistinguishable from a missing one);
   *   2. the caller must have a (non-deleted) appointment with the patient
   *      (403 — patients are readable clinic-wide, so a 404 would hide
   *      nothing, and a clear refusal is the better answer);
   *   3. only {@link PROVIDER_EDITABLE_CUSTOMER_FIELDS} may carry a value
   *      (403 naming the refused fields — never silently dropped, mirroring the
   *      clinical-field rule in `CustomerProfileService.upsert`).
   */
  async updateOwnPatient(
    tenantId: string,
    userId: string,
    id: string,
    dto: UpdateCustomerDto,
  ): Promise<Customer> {
    const customer = await this.loadOwnPatientOrThrow(tenantId, userId, id);

    const refused = Object.entries(dto)
      .filter(
        ([key, value]) =>
          value !== undefined && !PROVIDER_EDITABLE_CUSTOMER_FIELDS.has(key),
      )
      .map(([key]) => key);
    if (refused.length > 0) {
      throw new AppError(ErrorCode.FORBIDDEN, {
        message: `Changing ${refused.join(', ')} requires crm.customers.manage`,
      });
    }

    return this.applyUpdate(tenantId, id, customer, dto, {
      actorUserId: userId,
    });
  }

  /**
   * Ownership gate for the provider's other write surface (the 1:1 profile).
   * Same rules 1–2 as {@link updateOwnPatient}.
   */
  async assertOwnPatient(
    tenantId: string,
    userId: string,
    id: string,
  ): Promise<void> {
    await this.loadOwnPatientOrThrow(tenantId, userId, id);
  }

  private async loadOwnPatientOrThrow(
    tenantId: string,
    userId: string,
    id: string,
  ): Promise<Customer> {
    const customer = await this.findOneOrThrow(tenantId, id);
    const owns = await this.staffScope.hasAppointmentWithCustomer(
      tenantId,
      userId,
      id,
    );
    if (!owns) {
      throw new AppError(ErrorCode.FORBIDDEN, {
        message: 'You can only edit patients you have an appointment with',
      });
    }
    return customer;
  }

  private async applyUpdate(
    tenantId: string,
    id: string,
    customer: Customer,
    input: UpdateCustomerDto,
    ctx: CustomerWriteContext = {},
  ): Promise<Customer> {
    const dto: UpdateCustomerDto =
      typeof input.phone === 'string'
        ? { ...input, phone: canonicalPhone(input.phone) }
        : input;
    if (dto.national_id && dto.national_id !== customer.national_id) {
      await this.assertNationalIdUnique(tenantId, dto.national_id, id);
    }
    // CRM-DUP-01 — an edit may not turn this record into a second copy of
    // another patient (same phone digits AND same name).
    if (
      (dto.phone !== undefined && dto.phone !== customer.phone) ||
      (dto.full_name !== undefined && dto.full_name !== customer.full_name)
    ) {
      await this.assertNotSamePatient(
        this.customers,
        tenantId,
        dto.phone ?? customer.phone,
        dto.full_name ?? customer.full_name,
        id,
      );
    }

    const wasOptedIn = customer.marketing_opt_in === true;
    const { date_of_birth, ...rest } = dto;
    for (const [key, value] of Object.entries(rest)) {
      if (value !== undefined) (customer as any)[key] = value;
    }
    if (date_of_birth !== undefined) {
      customer.date_of_birth = date_of_birth
        ? new Date(date_of_birth)
        : undefined;
    }
    // F-20: keep the blind index in step with the identifier (also upgrades a legacy plaintext row
    // the first time it is saved with encryption on).
    if (this.fieldCrypto?.enabled) {
      customer.national_id_bidx = customer.national_id
        ? this.fieldCrypto.blindIndex(tenantId, customer.national_id)
        : null;
    }
    this.applyChronicDiseasesRule(customer);

    // A consent change is recorded with when, how and by whom. Withdrawing keeps
    // the last grant's date (the record of what was given) — revocation itself is
    // `marketing_opt_in = false` plus the audit row.
    const source = ctx.source ?? 'staff';
    const isOptedIn = customer.marketing_opt_in === true;
    const consentChanged = isOptedIn !== wasOptedIn;
    if (consentChanged && isOptedIn) {
      customer.marketing_opt_in_at = new Date();
      customer.marketing_opt_in_source = source;
    }

    const saved = await this.customers.save(customer);
    if (consentChanged) {
      await this.auditConsent(
        tenantId,
        id,
        wasOptedIn,
        isOptedIn,
        source,
        ctx.actorUserId,
      );
    }
    return saved;
  }

  /** Who changed whose consent, and how. Ids and booleans only — no contact details. */
  private async auditConsent(
    tenantId: string,
    customerId: string,
    before: boolean,
    after: boolean,
    source: ConsentSource,
    actorUserId?: string,
  ): Promise<void> {
    await this.audit?.record({
      tenantId,
      action: CUSTOMER_CONSENT_AUDIT_ACTION,
      entityType: 'customer',
      entityId: customerId,
      actorUserId,
      before: { marketingOptIn: before },
      after: { marketingOptIn: after, source },
    });
  }

  /**
   * Authoritative (not just DTO-level) enforcement of the chronic-disease
   * cross-field rule — the frontend and `@ValidateIf` on the DTO both check
   * this too, but this is the source of truth: `chronic_diseases` must be
   * non-empty when `has_chronic_diseases` is true, and is force-cleared
   * (including on a Yes→No edit that omits the field entirely) otherwise.
   */
  private applyChronicDiseasesRule(customer: Customer): void {
    if (customer.has_chronic_diseases) {
      if (!customer.chronic_diseases || !customer.chronic_diseases.trim()) {
        throw new AppError(ErrorCode.VALIDATION_ERROR, {
          message:
            'chronic_diseases is required when has_chronic_diseases is true',
        });
      }
    } else {
      customer.chronic_diseases = null;
    }
  }

  async remove(
    tenantId: string,
    id: string,
  ): Promise<{ id: string; deleted: boolean }> {
    await this.findOneOrThrow(tenantId, id);
    await this.customers.softDelete(id);
    return { id, deleted: true };
  }

  /**
   * Full detail view: profile + addresses + assigned tags.
   *
   * T108 (spec 014, US6, FR-H010a/d — BREAKING) — `profile`'s clinical
   * fields (`medical_history`, `allergies`, `blood_type`, `notes`) are
   * stripped unless `hasClinicalAccess` is true (the caller holds
   * `clinical.records.read`). This is a FIELD-level filter, not a relation-
   * level one: `emergency_contact_name`/`emergency_contact_phone` live on
   * the SAME `CustomerProfile` entity and MUST stay visible to reception
   * (FR-H010e) — `Customer`-level fields (contact, addresses, tags,
   * `has_chronic_diseases`, `chronic_diseases`, `has_health_insurance`) are
   * entirely unaffected, they were never clinical.
   */
  async getDetails(
    tenantId: string,
    id: string,
    hasClinicalAccess: boolean,
  ): Promise<Customer> {
    const customer = await this.customers.findOne({
      where: { id, tenant: { id: tenantId } },
      relations: { profile: true, addresses: true, tags: { tag: true } },
    });
    if (!customer) {
      throw new AppError(ErrorCode.NOT_FOUND, {
        message: 'Customer not found',
      });
    }
    if (!hasClinicalAccess && customer.profile) {
      const {
        medical_history: _medicalHistory,
        allergies: _allergies,
        blood_type: _bloodType,
        notes: _notes,
        ...rest
      } = customer.profile;
      customer.profile = rest as typeof customer.profile;
    }
    return customer;
  }

  /**
   * T044 (015-db-api-efficiency-audit, P7-2/ORM-001/R-08): a relation-shaped
   * `where: { tenant: { id } }` creates the same join a `relations:` option
   * does, and combined with `skip`/`take` forces TypeORM's DISTINCT-id-then-
   * hydrate branch — 2 round trips, not 1 (research.md R-01/R-08/R-10). No
   * relation is actually needed here (the list never used one), so this is
   * built as a query builder filtering the FK column resolved from entity
   * metadata (no entity exposes it as a plain property — R-11), with
   * `.limit()/.offset()` instead of `.take()/.skip()` — `SelectQueryBuilder`
   * only enters the two-query branch on `skip`/`take`, never on `limit`/
   * `offset` (R-10). `getManyAndCount()` still hydrates full `Customer`
   * entities, so the response shape is unchanged.
   */
  async list(
    tenantId: string,
    query: QueryCustomersDto,
    scope: PatientReadScope = { confined: false },
  ) {
    if (scope.confined && !scope.staffId) {
      return { data: [], total: 0, page: query.page, limit: query.limit };
    }
    const tenantFk = this.fk(this.customers, 'tenant');
    const qb = this.customers
      .createQueryBuilder('c')
      .where(`c."${tenantFk}" = :tenantId`, { tenantId })
      .orderBy('c.created_at', 'DESC')
      .addOrderBy('c.id', 'DESC') // stable pagination — see note on ties
      .limit(query.limit)
      .offset((query.page - 1) * query.limit);
    if (query.isActive !== undefined) {
      qb.andWhere('c.is_active = :isActive', { isActive: query.isActive });
    }
    if (scope.confined) {
      const own = this.ownPatientFilter('c.id', tenantId, scope.staffId!);
      qb.andWhere(own.sql, own.params);
    }

    const [data, total] = await qb.getManyAndCount();
    return { data, total, page: query.page, limit: query.limit };
  }

  /**
   * The ONE SQL rule for "a patient `staffId` has an appointment with" — the
   * read-side twin of `StaffScopeService.hasAppointmentWithCustomer` (any
   * status, soft-deleted appointments excluded), applied in-query so list
   * totals and pagination are computed over the confined set, never filtered
   * after the fact. Column names come from entity metadata (R-11).
   */
  private ownPatientFilter(
    customerIdExpr: string,
    tenantId: string,
    staffId: string,
  ): { sql: string; params: Record<string, string> } {
    const meta = this.customers.manager.connection.getMetadata(Appointment);
    const col = (property: string) => {
      const name = meta.findRelationWithPropertyPath(property)?.joinColumns[0]
        ?.databaseName;
      if (!name) throw new Error(`Appointment.${property} has no join column`);
      return name;
    };
    return {
      sql:
        `EXISTS (SELECT 1 FROM "${meta.tableName}" own_a` +
        ` WHERE own_a."${col('customer')}" = ${customerIdExpr}` +
        ` AND own_a."${col('tenant')}" = :ownScopeTenantId` +
        ` AND own_a."${col('staff')}" = :ownScopeStaffId` +
        ` AND own_a."deleted_at" IS NULL)`,
      params: { ownScopeTenantId: tenantId, ownScopeStaffId: staffId },
    };
  }

  /** Resolves `property`'s join-column database name from entity metadata —
   *  no entity exposes a relation's FK as a plain property (research.md
   *  R-11); the proven `DashboardSummaryService.fk()` pattern. */
  private fk(repo: Repository<Customer>, property: string): string {
    const relation = repo.metadata.findRelationWithPropertyPath(property);
    const column = relation?.joinColumns[0]?.databaseName;
    if (!column) {
      throw new Error(`${repo.metadata.name}.${property} has no join column`);
    }
    return column;
  }

  /**
   * Tenant-scoped search across name/email/phone/national_id (partial) + optional
   * tag filter. `national_id` is sensitive: it is matched here but never logged —
   * the term can reach a log only via the request URL, which the exception filter
   * never logs (route template + `query_keys` names only, LSA-06). Every OR branch spreads `base`, so tenant,
   * active and tag filters apply to a national_id match exactly as to the others.
   */
  async search(
    tenantId: string,
    dto: SearchCustomersDto,
    scope: PatientReadScope = { confined: false },
  ) {
    if (scope.confined && !scope.staffId) {
      return { data: [], total: 0, page: dto.page, limit: dto.limit };
    }
    const base: FindOptionsWhere<Customer> = { tenant: { id: tenantId } };
    if (dto.isActive !== undefined) base.is_active = dto.isActive;
    // Tag filter = ANY of the ids. Done as an `id IN (subquery)` rather than a
    // `where` on the joined `tags` relation: the latter also prunes the JOINED
    // rows, so a matched customer came back carrying only the filtered tag(s)
    // instead of its full tag list. The own-patient confinement rides on the
    // SAME `id` condition, so every OR branch below inherits it via `base`.
    const own = scope.confined
      ? this.ownPatientFilter('{alias}', tenantId, scope.staffId!)
      : null;
    if (dto.tagIds?.length || own) {
      base.id = Raw(
        (alias) =>
          [
            ...(dto.tagIds?.length
              ? [
                  `${alias} IN (SELECT "customerId" FROM customer_tag_relations WHERE "tagId" IN (:...filterTagIds))`,
                ]
              : []),
            ...(own ? [own.sql.split('{alias}').join(alias)] : []),
          ].join(' AND '),
        {
          ...(dto.tagIds?.length ? { filterTagIds: dto.tagIds } : {}),
          ...(own?.params ?? {}),
        },
      );
    }

    let where: FindOptionsWhere<Customer> | FindOptionsWhere<Customer>[] = base;
    const q = dto.q?.trim();
    if (q) {
      // Literal substring: `%`/`_` typed by the user are not wildcards.
      const term = containsPattern(q);
      const nationalIdCandidates =
        this.fieldCrypto?.blindIndexCandidates(tenantId, q) ?? [];
      // Phones are stored E.164 (`+9665…`) while staff type `05…`; compare
      // digits so every common spelling (and a partial one) finds the patient.
      const digits = phoneSearchDigits(q);
      where = [
        { ...base, full_name: ILike(term) },
        // WhatsApp-originated patients often have only this name — it is what
        // the picker displays for them, so it must be searchable too.
        { ...base, whatsapp_name: ILike(term) },
        { ...base, email: ILike(term) },
        { ...base, phone: ILike(term) },
        ...(digits
          ? [
              {
                ...base,
                phone: Raw(
                  (alias) =>
                    `regexp_replace(${alias}, '\\D', '', 'g') LIKE :phoneDigits`,
                  { phoneDigits: `%${digits}%` },
                ),
              },
            ]
          : []),
        ...(this.fieldCrypto?.enabled
          ? [
              // Encryption on: legacy (not yet encrypted) rows keep the partial match, and Raw
              // bypasses the column transformer that would otherwise encrypt the LIKE pattern...
              {
                ...base,
                national_id: Raw((alias) => `${alias} ILIKE :nidTerm`, {
                  nidTerm: term,
                }),
              },
              // ...while encrypted rows match the WHOLE identifier only (HMAC blind index):
              // partial matching would need the plaintext in the database.
              ...(nationalIdCandidates.length
                ? [{ ...base, national_id_bidx: In(nationalIdCandidates) }]
                : []),
            ]
          : [{ ...base, national_id: ILike(term) }]),
      ];
    }

    const [data, total] = await this.customers.findAndCount({
      where,
      relations: { tags: { tag: true } },
      order: { created_at: 'DESC', id: 'DESC' }, // id = stable-pagination tiebreaker
      skip: (dto.page - 1) * dto.limit,
      take: dto.limit,
    });
    return { data, total, page: dto.page, limit: dto.limit };
  }

  /**
   * System-initiated consent-state write (FND-024). Deliberately NOT exposed
   * via `UpdateCustomerDto` / the public update endpoint — an opt-out must
   * only ever be set by genuine inbound-keyword detection (or another
   * verified system path), never spoofable through a normal PATCH request.
   */
  async recordOptOut(
    tenantId: string,
    customerId: string,
    source: string,
  ): Promise<void> {
    // An opt-out is also a withdrawal of marketing consent: leaving
    // `marketing_opt_in` true would keep the patient in every marketing audience
    // that only checks that flag. Read first so the audit row says what changed.
    const before = await this.customers.findOne({
      where: { id: customerId, tenant: { id: tenantId } },
      select: { id: true, marketing_opt_in: true },
    });
    await this.customers.update(
      { id: customerId, tenant: { id: tenantId } },
      {
        opted_out_at: new Date(),
        opt_out_source: source,
        marketing_opt_in: false,
      },
    );
    if (before?.marketing_opt_in) {
      await this.auditConsent(
        tenantId,
        customerId,
        true,
        false,
        source === 'inbound_keyword' ? 'inbound_keyword' : 'staff',
      );
    }
  }

  /**
   * Spec 022 (T054) — the patient's own marketing choice for this clinic, made in their verified
   * ZiyaraBooking account (contracts/patient-portal-api.md §Preferences). Recorded and audited like a
   * staff change, with source `patient_portal`. It never lifts an opt-out the patient sent by reply
   * (`opted_out_at`): that one is lifted only through the clinic's own channel. Returns whether the
   * flag changed.
   */
  async setMarketingConsentFromPortal(
    tenantId: string,
    customerId: string,
    optedIn: boolean,
  ): Promise<boolean> {
    const before = await this.customers.findOne({
      where: { id: customerId, tenant: { id: tenantId } },
      select: { id: true, marketing_opt_in: true, opted_out_at: true },
    });
    if (!before) return false;
    if (optedIn && before.opted_out_at) {
      throw new AppError(ErrorCode.CONFLICT, {
        message: 'You stopped messages from this clinic by reply.',
        publicContext: { reason: 'MARKETING_STOPPED' },
      });
    }
    const was = before.marketing_opt_in === true;
    if (was === optedIn) return false;
    await this.customers.update(
      { id: customerId, tenant: { id: tenantId } },
      optedIn
        ? {
            marketing_opt_in: true,
            marketing_opt_in_at: new Date(),
            marketing_opt_in_source: 'patient_portal',
          }
        : { marketing_opt_in: false },
    );
    await this.auditConsent(
      tenantId,
      customerId,
      was,
      optedIn,
      'patient_portal',
    );
    return true;
  }

  /**
   * System-initiated write of the patient's confirmed health-insurance
   * answer — used by the AI booking flow (`AiToolDispatchService`) to persist
   * an answer collected mid-conversation, outside the general `update()` DTO
   * path, so a returning patient's next booking can confirm it instead of
   * asking again.
   */
  async setInsuranceStatus(
    tenantId: string,
    customerId: string,
    hasInsurance: boolean,
  ): Promise<void> {
    await this.customers.update(
      { id: customerId, tenant: { id: tenantId } },
      { has_health_insurance: hasInsurance },
    );
  }

  /**
   * The READ twin of {@link findOneOrThrow} for every sub-resource read
   * addressed by a patient id (addresses, files, notes, profile, tags): also
   * applies the ambient principal's own-patient confinement
   * (`StaffScopeService.assertMayReadPatient`), so a doctor gets the same 404
   * for another doctor's patient as for a missing one. Writes keep using
   * `findOneOrThrow` — they are governed by their own permissions/ownership.
   */
  async findReadableOrThrow(tenantId: string, id: string): Promise<Customer> {
    const customer = await this.findOneOrThrow(tenantId, id);
    await this.staffScope.assertMayReadPatient(tenantId, id);
    return customer;
  }

  /** Bare ownership/existence check — reused by the sub-resource services. */
  async findOneOrThrow(tenantId: string, id: string): Promise<Customer> {
    const customer = await this.customers.findOne({
      where: { id, tenant: { id: tenantId } },
    });
    if (!customer) {
      throw new AppError(ErrorCode.NOT_FOUND, {
        message: 'Customer not found',
      });
    }
    return customer;
  }

  /**
   * `national_id` is optional, so this is only ever called when a value is
   * actually given. The partial unique index
   * (`UQ_customers_tenant_national_id`, scoped to live rows only) is the real
   * backstop against a concurrent-insert race; this just gives the common
   * case a friendly 409 instead of a raw constraint violation. Uses the
   * repository's default (non-`withDeleted`) scope, so a soft-deleted
   * customer's national_id never blocks this check.
   */
  /**
   * The live patient in `tenantId` who is the same person as (phone, name), if
   * any: the phone's DIGITS match (so "050 000 0000" and "0500000000" are one
   * number) and the normalised name matches. Tenant-scoped like every other
   * read here — another clinic's patients are never consulted. An empty name
   * or phone never matches anything.
   */
  private async findSamePatient(
    repo: Repository<Customer>,
    tenantId: string,
    phone: string | null | undefined,
    fullName: string | null | undefined,
    excludeId?: string,
  ): Promise<Customer | undefined> {
    const wanted = normalizePersonName(fullName);
    const digits = phoneDigits(phone);
    if (!wanted || !digits) return undefined;
    const sharing = await repo.find({
      where: {
        tenant: { id: tenantId },
        phone: Raw(
          (alias) => `regexp_replace(${alias}, '\\D', '', 'g') = :digits`,
          {
            digits,
          },
        ),
      },
      order: { created_at: 'ASC' },
      take: SAME_PHONE_LOOKUP_LIMIT,
    });
    return sharing.find(
      (c) => c.id !== excludeId && normalizePersonName(c.full_name) === wanted,
    );
  }

  private async assertNotSamePatient(
    repo: Repository<Customer>,
    tenantId: string,
    phone: string | null | undefined,
    fullName: string | null | undefined,
    excludeId?: string,
  ): Promise<void> {
    const existing = await this.findSamePatient(
      repo,
      tenantId,
      phone,
      fullName,
      excludeId,
    );
    if (existing) {
      throw new AppError(ErrorCode.DUPLICATE_PATIENT, {
        // Same tenant only (findSamePatient is tenant-scoped): lets the UI
        // open the existing record instead of creating a second one.
        publicContext: { existingCustomerId: existing.id },
      });
    }
  }

  /**
   * Runs `work` in a transaction holding a lock on (tenant, phone digits), so
   * a same-patient check and the insert it guards are atomic with respect to
   * any other create for the same number. Transaction-scoped advisory lock:
   * released on commit/rollback, never leaks, and touches no rows.
   */
  private withPatientIdentityLock<T>(
    tenantId: string,
    phone: string | null | undefined,
    work: (repo: Repository<Customer>) => Promise<T>,
    // The caller's open transaction, when it already has one (the plan-cap
    // admission in `create`): joined instead of opening a nested one.
    inTransaction?: EntityManager,
  ): Promise<T> {
    const run = async (manager: EntityManager): Promise<T> => {
      await manager.query('SELECT pg_advisory_xact_lock(hashtext($1))', [
        `customer-identity:${tenantId}:${phoneDigits(phone)}`,
      ]);
      return work(manager.getRepository(Customer));
    };
    return inTransaction
      ? run(inTransaction)
      : this.customers.manager.transaction(run);
  }

  private async assertNationalIdUnique(
    tenantId: string,
    nationalId: string,
    excludeId?: string,
  ): Promise<void> {
    const ids = await this.liveIdsByNationalId(tenantId, nationalId);
    if (ids.some((id) => id !== excludeId)) {
      throw new AppError(ErrorCode.CONFLICT, {
        message: 'A customer with this ID number already exists',
      });
    }
  }

  /** Ids (at most two) of this tenant's live customers holding `nationalId`. Tenant-scoped like every read here. */
  private async liveIdsByNationalId(
    tenantId: string,
    nationalId: string,
  ): Promise<string[]> {
    if (!this.fieldCrypto?.enabled) {
      const existing = await this.customers.findOne({
        where: { tenant: { id: tenantId }, national_id: nationalId },
      });
      return existing ? [existing.id] : [];
    }
    // F-20: an encrypted row is found through its blind index; a legacy plaintext row through the
    // column itself. Query-builder parameters bypass the column transformer, so the plaintext
    // comparison below really is plaintext-vs-plaintext.
    const candidates =
      this.fieldCrypto?.blindIndexCandidates(tenantId, nationalId) ?? [];
    const qb = this.customers
      .createQueryBuilder('c')
      .select('c.id', 'id')
      .where('c."tenantId" = :tenantId', { tenantId })
      .andWhere(
        new Brackets((b) => {
          b.where('c.national_id = :plain', { plain: nationalId });
          if (candidates.length) {
            b.orWhere('c.national_id_bidx IN (:...candidates)', { candidates });
          }
        }),
      )
      .limit(2);
    const rows = await qb.getRawMany<{ id: string }>();
    return rows.map((r) => r.id);
  }
}
