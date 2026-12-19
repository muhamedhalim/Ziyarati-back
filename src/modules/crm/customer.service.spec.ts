import { Test, TestingModule } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';

import {
  CustomerService,
  PROVIDER_EDITABLE_CUSTOMER_FIELDS,
} from './customer.service';
import { Customer } from '../../entities/CRM/Customer';
import { AppError, ErrorCode } from '../../common/errors';
import { StaffScopeService } from '../../core/staff-scope/staff-scope.service';
import {
  createMockRepository,
  createMockQueryBuilder,
  MockRepository,
} from '../../../test/utils/mock-factories';
import { UsageService } from '../subscription-billing/usage.service';

const TENANT = 't1';

describe('CustomerService', () => {
  let service: CustomerService;
  let customers: MockRepository;
  let usage: { withCountCap: jest.Mock };
  let staffScope: { hasAppointmentWithCustomer: jest.Mock };

  let identityLock: jest.Mock;

  beforeEach(async () => {
    customers = createMockRepository();
    // create() checks for the same patient and inserts inside one transaction
    // holding an advisory lock on (tenant, phone digits) — CRM-DUP-01.
    identityLock = jest.fn();
    (customers as unknown as { manager: unknown }).manager = {
      transaction: jest.fn(async (work: (m: unknown) => unknown) =>
        work({ query: identityLock, getRepository: () => customers }),
      ),
    };
    staffScope = {
      hasAppointmentWithCustomer: jest.fn().mockResolvedValue(true),
    };
    // T044 (015-db-api-efficiency-audit, P7-2/ORM-001): list() now reads the
    // tenant FK column via entity metadata (R-11 — Customer exposes no plain
    // `tenantId` property), the same `.metadata.findRelationWithPropertyPath`
    // pattern used elsewhere in this audit. `tenantId` matches the real
    // column name (BaselineSchema migration: `customers."tenantId"`).
    (customers as unknown as { metadata: unknown }).metadata = {
      name: 'Customer',
      findRelationWithPropertyPath: (path: string) =>
        path === 'tenant'
          ? { joinColumns: [{ databaseName: 'tenantId' }] }
          : undefined,
    };
    // `withCountCap` (BAO-06) runs the count and the write on ONE manager; here a
    // pass-through that hands both the same fake manager the identity lock uses.
    usage = {
      withCountCap: jest.fn(
        async (
          _tenantId: string,
          _caps: unknown,
          count: (m: unknown) => Promise<number>,
          write: (m: unknown) => Promise<unknown>,
        ) => {
          const manager = {
            // The cap count goes through the shared counting rule (a raw query on the manager);
            // answer it from the mock repository's count, forward everything else (the lock).
            query: jest.fn(async (sql: string, params?: unknown[]) =>
              /FROM "customers"/.test(sql)
                ? [{ n: String(await customers.count()) }]
                : identityLock(sql, params),
            ),
            getRepository: () => customers,
          };
          await count(manager);
          return write(manager);
        },
      ),
    };
    const moduleRef: TestingModule = await Test.createTestingModule({
      providers: [
        CustomerService,
        { provide: getRepositoryToken(Customer), useValue: customers },
        { provide: UsageService, useValue: usage },
        { provide: StaffScopeService, useValue: staffScope },
      ],
    }).compile();
    service = moduleRef.get(CustomerService);
  });

  afterEach(() => jest.clearAllMocks());

  describe('create', () => {
    // `max_customers` is a real plan cap and "add a patient" is the deliberate
    // action it should refuse. Scoped to CRM, so a tenant running on a
    // super-admin grant (no plan) passes rather than 404ing.
    it('checks the max_customers plan cap, atomically with the insert', async () => {
      customers.findOne.mockResolvedValueOnce(null);
      customers.count.mockResolvedValueOnce(7);
      await service.create(TENANT, {
        phone: '+966500',
        email: 'a@b.com',
      } as any);
      expect(usage.withCountCap).toHaveBeenCalledWith(
        TENANT,
        [{ resource: 'customers' }],
        expect.any(Function),
        expect.any(Function),
      );
      // The count is read by the shared counting rule, on the transaction's own manager.
      expect(customers.count).toHaveBeenCalledTimes(1);
    });

    it('SUB-15: a bot-driven booking applies no patient cap, but still runs through the same transaction', async () => {
      customers.findOne.mockResolvedValueOnce(null);
      await service.create(
        TENANT,
        { phone: '+966500', email: 'a@b.com' } as any,
        { allowOverPlanCap: true },
      );
      expect(usage.withCountCap).toHaveBeenCalledWith(
        TENANT,
        [],
        expect.any(Function),
        expect.any(Function),
      );
    });

    it('the insert and the same-patient check join the cap transaction instead of opening a nested one', async () => {
      customers.save.mockResolvedValueOnce({ id: 'c1' });
      await service.create(TENANT, {
        phone: '+966500',
        email: 'a@b.com',
      } as any);
      expect(
        (customers as unknown as { manager: { transaction: jest.Mock } })
          .manager.transaction,
      ).not.toHaveBeenCalled();
      // …and the per-(tenant, phone) advisory lock is still taken, inside it.
      expect(identityLock).toHaveBeenCalledWith(
        'SELECT pg_advisory_xact_lock(hashtext($1))',
        [expect.stringContaining(TENANT)],
      );
    });

    it('does not write when the plan cap refuses', async () => {
      usage.withCountCap.mockRejectedValueOnce(
        Object.assign(new Error('cap'), {
          code: ErrorCode.UNPROCESSABLE_ENTITY,
        }),
      );
      await expect(
        service.create(TENANT, { phone: '+966500', email: 'a@b.com' } as any),
      ).rejects.toMatchObject({ code: ErrorCode.UNPROCESSABLE_ENTITY });
      expect(customers.save).not.toHaveBeenCalled();
    });

    it('creates a customer', async () => {
      customers.save.mockResolvedValueOnce({ id: 'c1' });
      await expect(
        service.create(TENANT, { phone: '+966500', email: 'a@b.com' } as any),
      ).resolves.toEqual({ id: 'c1' });
    });

    // Product requirement: phone is NOT a uniqueness key — multiple customers
    // may legitimately share one (e.g. a shared household line). Unlike
    // national_id below, no pre-check is even attempted for phone.
    it('a shared phone alone is not a duplicate — a household member with another name is created', async () => {
      customers.find.mockResolvedValueOnce([
        { id: 'c-mother', full_name: 'Huda Salem', phone: '+966500000000' },
      ]);
      customers.save.mockResolvedValueOnce({ id: 'c2' });
      await expect(
        service.create(TENANT, {
          full_name: 'Adam Salem',
          phone: '+966500000000',
        } as any),
      ).resolves.toEqual({ id: 'c2' });
      expect(customers.findOne).not.toHaveBeenCalled();
    });

    describe('same patient (CRM-DUP-01)', () => {
      it('refuses a second record with the same phone AND name, pointing at the existing one', async () => {
        customers.find.mockResolvedValueOnce([
          {
            id: 'c-existing',
            full_name: 'Sara Al-Otaibi',
            phone: '+966 50 000 0000',
          },
        ]);
        await expect(
          service.create(TENANT, {
            full_name: '  sara   al-otaibi ',
            phone: '+966500000000',
          } as any),
        ).rejects.toMatchObject({
          code: ErrorCode.DUPLICATE_PATIENT,
          publicContext: { existingCustomerId: 'c-existing' },
        });
        expect(customers.save).not.toHaveBeenCalled();
      });

      it("compares phone DIGITS inside the caller's tenant only, under a (tenant, digits) lock", async () => {
        customers.find.mockResolvedValueOnce([]);
        await service.create(TENANT, {
          full_name: 'Sara',
          phone: '050-000 0000',
        } as any);
        const where = customers.find.mock.calls[0][0].where;
        expect(where.tenant).toEqual({ id: TENANT });
        // Raw(...) over regexp_replace(phone, non-digits) = the typed number's digits.
        expect(where.phone.getSql('"phone"')).toContain(
          'regexp_replace("phone"',
        );
        expect(where.phone.objectLiteralParameters).toEqual({
          digits: '0500000000',
        });
        expect(identityLock).toHaveBeenCalledWith(
          'SELECT pg_advisory_xact_lock(hashtext($1))',
          [`customer-identity:${TENANT}:0500000000`],
        );
        expect(customers.save).toHaveBeenCalledTimes(1);
      });

      it('never treats a record without a name as the same patient', async () => {
        customers.find.mockResolvedValue([
          { id: 'c-x', full_name: null, phone: '0500000000' },
        ]);
        customers.save.mockResolvedValueOnce({ id: 'c-new' });
        await expect(
          service.create(TENANT, { phone: '0500000000' } as any),
        ).resolves.toEqual({ id: 'c-new' });
        customers.save.mockResolvedValueOnce({ id: 'c-new2' });
        await expect(
          service.create(TENANT, {
            full_name: 'Sara',
            phone: '0500000000',
          } as any),
        ).resolves.toEqual({ id: 'c-new2' });
      });

      it('an edit may not turn a record into a copy of another patient, but may keep its own identity', async () => {
        customers.findOne.mockResolvedValueOnce({
          id: 'c-1',
          full_name: 'Adam',
          phone: '0500000000',
        });
        customers.find.mockResolvedValueOnce([
          { id: 'c-2', full_name: 'Huda', phone: '0500000000' },
        ]);
        await expect(
          service.update(TENANT, 'c-1', { full_name: 'Huda' } as any),
        ).rejects.toMatchObject({
          code: ErrorCode.DUPLICATE_PATIENT,
          publicContext: { existingCustomerId: 'c-2' },
        });

        // Re-saving its own phone/name (it IS the only match) is not a conflict.
        customers.findOne.mockResolvedValueOnce({
          id: 'c-1',
          full_name: 'Adam',
          phone: '0500000000',
        });
        customers.find.mockResolvedValueOnce([
          { id: 'c-1', full_name: 'Adam', phone: '050 000 0000' },
        ]);
        await expect(
          service.update(TENANT, 'c-1', { phone: '050 000 0000' } as any),
        ).resolves.toBeDefined();
      });
    });

    it('rejects a duplicate national_id within the tenant', async () => {
      customers.findOne.mockResolvedValueOnce({ id: 'existing' });
      await expect(
        service.create(TENANT, {
          phone: '+966500',
          email: 'a@b.com',
          national_id: 'ID-1',
        } as any),
      ).rejects.toMatchObject({
        code: ErrorCode.CONFLICT,
      });
    });

    // M-09/T157 gap-closure: recipient locale must be persisted at create time
    // (the only settable-by-staff signal, since customers have no
    // authenticated UI of their own to declare a locale — see data-model.md §2.6).
    it('[M-09] persists preferred_locale when provided', async () => {
      customers.findOne.mockResolvedValueOnce(null);
      customers.save.mockImplementationOnce(async (c: any) => c);
      const res = await service.create(TENANT, {
        phone: '+966500',
        email: 'a@b.com',
        preferred_locale: 'ar',
      } as any);
      expect(res).toEqual(expect.objectContaining({ preferred_locale: 'ar' }));
    });

    it('[M-09] leaves preferred_locale undefined (not a guessed default) when omitted', async () => {
      customers.findOne.mockResolvedValueOnce(null);
      customers.save.mockImplementationOnce(async (c: any) => c);
      const res = await service.create(TENANT, {
        phone: '+966500',
        email: 'a@b.com',
      } as any);
      expect(res.preferred_locale).toBeUndefined();
    });

    it('persists chronic_diseases when has_chronic_diseases is true', async () => {
      customers.findOne.mockResolvedValueOnce(null);
      customers.save.mockImplementationOnce(async (c: any) => c);
      const res = await service.create(TENANT, {
        phone: '+966500',
        email: 'a@b.com',
        has_chronic_diseases: true,
        chronic_diseases: 'Type 2 diabetes',
      } as any);
      expect(res).toEqual(
        expect.objectContaining({
          has_chronic_diseases: true,
          chronic_diseases: 'Type 2 diabetes',
        }),
      );
    });

    it('rejects has_chronic_diseases=true without chronic_diseases (server-side, not just DTO)', async () => {
      customers.findOne.mockResolvedValueOnce(null);
      await expect(
        service.create(TENANT, {
          phone: '+966500',
          email: 'a@b.com',
          has_chronic_diseases: true,
        } as any),
      ).rejects.toMatchObject({ code: ErrorCode.VALIDATION_ERROR });
      expect(customers.save).not.toHaveBeenCalled();
    });

    it('forces chronic_diseases to null when has_chronic_diseases is false, even if a value was sent', async () => {
      customers.findOne.mockResolvedValueOnce(null);
      customers.save.mockImplementationOnce(async (c: any) => c);
      const res = await service.create(TENANT, {
        phone: '+966500',
        email: 'a@b.com',
        has_chronic_diseases: false,
        chronic_diseases: 'should be ignored',
      } as any);
      expect(res.chronic_diseases).toBeNull();
    });

    it('defaults has_chronic_diseases to false and chronic_diseases to null when omitted', async () => {
      customers.findOne.mockResolvedValueOnce(null);
      customers.save.mockImplementationOnce(async (c: any) => c);
      const res = await service.create(TENANT, {
        phone: '+966500',
        email: 'a@b.com',
      } as any);
      expect(res.has_chronic_diseases).toBe(false);
      expect(res.chronic_diseases).toBeNull();
    });

    it('persists has_health_insurance when provided', async () => {
      customers.findOne.mockResolvedValueOnce(null);
      customers.save.mockImplementationOnce(async (c: any) => c);
      const res = await service.create(TENANT, {
        phone: '+966500',
        email: 'a@b.com',
        has_health_insurance: true,
      } as any);
      expect(res.has_health_insurance).toBe(true);
    });

    it('leaves has_health_insurance undefined (tri-state "never asked") when omitted', async () => {
      customers.findOne.mockResolvedValueOnce(null);
      customers.save.mockImplementationOnce(async (c: any) => c);
      const res = await service.create(TENANT, {
        phone: '+966500',
        email: 'a@b.com',
      } as any);
      expect(res.has_health_insurance).toBeUndefined();
    });
  });

  describe('phone is persisted canonical (import / integration / AI paths hand over raw rows)', () => {
    it('create stores a national spelling as E.164', async () => {
      customers.save.mockImplementationOnce(async (c: any) => c);
      await service.create(TENANT, {
        phone: '0501234567',
        email: 'a@b.com',
      } as any);
      expect(customers.create).toHaveBeenCalledWith(
        expect.objectContaining({ phone: '+966501234567' }),
      );
    });

    it('create keeps an unparseable value untouched (never repaired or truncated)', async () => {
      customers.save.mockImplementationOnce(async (c: any) => c);
      await service.create(TENANT, {
        phone: '+966500',
        email: 'a@b.com',
      } as any);
      expect(customers.create).toHaveBeenCalledWith(
        expect.objectContaining({ phone: '+966500' }),
      );
    });

    it('update stores a national spelling as E.164', async () => {
      customers.findOne.mockResolvedValueOnce({ id: 'c1', phone: '+966500' });
      customers.save.mockImplementationOnce(async (c: any) => c);
      const res = await service.update(TENANT, 'c1', {
        phone: '0551234567',
      } as any);
      expect(res.phone).toBe('+966551234567');
    });
  });

  describe('update', () => {
    it('updates phone freely (not a uniqueness key) — no extra lookup beyond findOneOrThrow', async () => {
      customers.findOne.mockResolvedValueOnce({ id: 'c1', phone: '+966500' }); // findOneOrThrow only
      customers.save.mockImplementationOnce(async (c: any) => c);
      const res = await service.update(TENANT, 'c1', {
        phone: '+966511',
        full_name: 'New',
      } as any);
      expect(res).toEqual(
        expect.objectContaining({ phone: '+966511', full_name: 'New' }),
      );
      expect(customers.findOne).toHaveBeenCalledTimes(1);
    });

    it('throws when the customer does not exist', async () => {
      customers.findOne.mockResolvedValueOnce(null);
      await expect(
        service.update(TENANT, 'x', {} as any),
      ).rejects.toMatchObject({ code: ErrorCode.NOT_FOUND });
    });

    it('rejects an update to a national_id already used by another customer', async () => {
      customers.findOne
        .mockResolvedValueOnce({
          id: 'c1',
          phone: '+966500',
          national_id: null,
        })
        .mockResolvedValueOnce({ id: 'c2' }); // national_id taken by another
      await expect(
        service.update(TENANT, 'c1', { national_id: 'ID-1' } as any),
      ).rejects.toMatchObject({
        code: ErrorCode.CONFLICT,
      });
    });

    it('[M-09] updates preferred_locale via the generic field loop', async () => {
      customers.findOne.mockResolvedValueOnce({
        id: 'c1',
        phone: '+966500',
        preferred_locale: undefined,
      });
      customers.save.mockImplementationOnce(async (c: any) => c);
      const res = await service.update(TENANT, 'c1', {
        preferred_locale: 'ar',
      } as any);
      expect(res).toEqual(expect.objectContaining({ preferred_locale: 'ar' }));
    });

    it('clears chronic_diseases when editing from Yes to No, even if only the boolean is sent', async () => {
      customers.findOne.mockResolvedValueOnce({
        id: 'c1',
        phone: '+966500',
        has_chronic_diseases: true,
        chronic_diseases: 'Type 2 diabetes',
      });
      customers.save.mockImplementationOnce(async (c: any) => c);
      const res = await service.update(TENANT, 'c1', {
        has_chronic_diseases: false,
      } as any);
      expect(res.has_chronic_diseases).toBe(false);
      expect(res.chronic_diseases).toBeNull();
    });

    it('rejects switching has_chronic_diseases to true without supplying chronic_diseases', async () => {
      customers.findOne.mockResolvedValueOnce({
        id: 'c1',
        phone: '+966500',
        has_chronic_diseases: false,
        chronic_diseases: null,
      });
      await expect(
        service.update(TENANT, 'c1', { has_chronic_diseases: true } as any),
      ).rejects.toMatchObject({ code: ErrorCode.VALIDATION_ERROR });
      expect(customers.save).not.toHaveBeenCalled();
    });

    it('keeps existing chronic_diseases text on an update that does not touch either field', async () => {
      customers.findOne.mockResolvedValueOnce({
        id: 'c1',
        phone: '+966500',
        has_chronic_diseases: true,
        chronic_diseases: 'Asthma',
      });
      customers.save.mockImplementationOnce(async (c: any) => c);
      const res = await service.update(TENANT, 'c1', {
        full_name: 'New',
      } as any);
      expect(res.chronic_diseases).toBe('Asthma');
    });
  });

  // Doctor's `crm.customers.update_own` path — ownership + a field allow-list.
  describe('updateOwnPatient / assertOwnPatient', () => {
    const DOCTOR_USER = 'doctor-user';

    it('lets a provider edit the contact/demographic fields of a patient they have an appointment with', async () => {
      customers.findOne.mockResolvedValueOnce({ id: 'c1', phone: '+966500' });
      customers.save.mockImplementationOnce(async (c: any) => c);

      const res = await service.updateOwnPatient(TENANT, DOCTOR_USER, 'c1', {
        full_name: 'New Name',
        phone: '+966511',
        email: 'new@x.com',
        gender: 'FEMALE',
        date_of_birth: '1990-01-01',
        preferred_locale: 'ar',
      } as any);

      expect(res).toEqual(
        expect.objectContaining({ full_name: 'New Name', phone: '+966511' }),
      );
      expect(staffScope.hasAppointmentWithCustomer).toHaveBeenCalledWith(
        TENANT,
        DOCTOR_USER,
        'c1',
      );
    });

    it('costs exactly ONE customer lookup — the shared update body is not re-loaded', async () => {
      customers.findOne.mockResolvedValueOnce({ id: 'c1', phone: '+966500' });
      customers.save.mockImplementationOnce(async (c: any) => c);

      await service.updateOwnPatient(TENANT, DOCTOR_USER, 'c1', {
        full_name: 'X',
      } as any);

      expect(customers.findOne).toHaveBeenCalledTimes(1);
    });

    it('refuses a patient the provider has NO appointment with (403) and never writes', async () => {
      customers.findOne.mockResolvedValueOnce({ id: 'c2' });
      staffScope.hasAppointmentWithCustomer.mockResolvedValueOnce(false);

      await expect(
        service.updateOwnPatient(TENANT, DOCTOR_USER, 'c2', {
          full_name: 'Hijack',
        } as any),
      ).rejects.toMatchObject({ code: ErrorCode.FORBIDDEN });
      expect(customers.save).not.toHaveBeenCalled();
    });

    it('404s a customer that is not in this tenant BEFORE asking about the relationship — a foreign id is indistinguishable from a missing one', async () => {
      customers.findOne.mockResolvedValueOnce(null);

      await expect(
        service.updateOwnPatient(TENANT, DOCTOR_USER, 'foreign', {
          full_name: 'x',
        } as any),
      ).rejects.toMatchObject({ code: ErrorCode.NOT_FOUND });
      expect(staffScope.hasAppointmentWithCustomer).not.toHaveBeenCalled();
    });

    it.each([
      'is_active',
      'marketing_opt_in',
      'source',
      'national_id',
      'whatsapp_id',
      'whatsapp_name',
      'has_health_insurance',
    ])(
      'refuses %s (needs crm.customers.manage) with 403, naming the field — never silently dropped',
      async (field) => {
        customers.findOne.mockResolvedValueOnce({ id: 'c1', phone: '+966500' });

        await expect(
          service.updateOwnPatient(TENANT, DOCTOR_USER, 'c1', {
            full_name: 'ok',
            [field]: field === 'is_active' ? false : 'x',
          } as any),
        ).rejects.toMatchObject({
          code: ErrorCode.FORBIDDEN,
          message: expect.stringContaining(field),
        });
        expect(customers.save).not.toHaveBeenCalled();
      },
    );

    it('a refused field is refused even when it is the ONLY field, and an undefined value does not trip the allow-list', async () => {
      customers.findOne.mockResolvedValue({ id: 'c1', phone: '+966500' });
      customers.save.mockImplementation(async (c: any) => c);

      await expect(
        service.updateOwnPatient(TENANT, DOCTOR_USER, 'c1', {
          national_id: 'ID-9',
        } as any),
      ).rejects.toMatchObject({ code: ErrorCode.FORBIDDEN });

      // A DTO instance can carry own keys whose value is undefined; those must
      // not count as an attempted change.
      await expect(
        service.updateOwnPatient(TENANT, DOCTOR_USER, 'c1', {
          full_name: 'ok',
          is_active: undefined,
          national_id: undefined,
        } as any),
      ).resolves.toBeDefined();
    });

    it('the allow-list is an ALLOW-list: exactly the intake/contact fields, nothing else', () => {
      expect([...PROVIDER_EDITABLE_CUSTOMER_FIELDS].sort()).toEqual([
        'chronic_diseases',
        'date_of_birth',
        'email',
        'full_name',
        'gender',
        'has_chronic_diseases',
        'phone',
        'preferred_locale',
      ]);
    });

    it('keeps the chronic-disease cross-field rule authoritative on the provider path too', async () => {
      customers.findOne.mockResolvedValueOnce({
        id: 'c1',
        phone: '+966500',
        has_chronic_diseases: false,
        chronic_diseases: null,
      });

      await expect(
        service.updateOwnPatient(TENANT, DOCTOR_USER, 'c1', {
          has_chronic_diseases: true,
        } as any),
      ).rejects.toMatchObject({ code: ErrorCode.VALIDATION_ERROR });
    });

    it('assertOwnPatient (used by the profile write) applies the same tenant + relationship rules', async () => {
      customers.findOne.mockResolvedValueOnce({ id: 'c1' });
      await expect(
        service.assertOwnPatient(TENANT, DOCTOR_USER, 'c1'),
      ).resolves.toBeUndefined();

      customers.findOne.mockResolvedValueOnce({ id: 'c2' });
      staffScope.hasAppointmentWithCustomer.mockResolvedValueOnce(false);
      await expect(
        service.assertOwnPatient(TENANT, DOCTOR_USER, 'c2'),
      ).rejects.toMatchObject({ code: ErrorCode.FORBIDDEN });

      customers.findOne.mockResolvedValueOnce(null);
      await expect(
        service.assertOwnPatient(TENANT, DOCTOR_USER, 'nope'),
      ).rejects.toMatchObject({ code: ErrorCode.NOT_FOUND });
    });

    it('the ordinary update() path (manage holders, the integration API) never consults the relationship', async () => {
      customers.findOne.mockResolvedValueOnce({ id: 'c1', phone: '+966500' });
      customers.save.mockImplementationOnce(async (c: any) => c);

      await service.update(TENANT, 'c1', {
        national_id: undefined,
        source: 'x',
      } as any);

      expect(staffScope.hasAppointmentWithCustomer).not.toHaveBeenCalled();
    });
  });

  describe('remove / getDetails / findOneOrThrow', () => {
    it('soft-deletes an existing customer', async () => {
      customers.findOne.mockResolvedValueOnce({ id: 'c1' });
      const res = await service.remove(TENANT, 'c1');
      expect(customers.softDelete).toHaveBeenCalledWith('c1');
      expect(res).toEqual({ id: 'c1', deleted: true });
    });

    it('getDetails throws NOT_FOUND for an unknown/cross-tenant id', async () => {
      customers.findOne.mockResolvedValueOnce(null);
      await expect(
        service.getDetails(TENANT, 'x', false),
      ).rejects.toMatchObject({
        code: ErrorCode.NOT_FOUND,
      });
    });

    describe('getDetails — T108 (spec 014, US6, FR-H010a/d/e — BREAKING)', () => {
      const customerWithProfile = () => ({
        id: 'c1',
        full_name: 'Test Patient',
        has_chronic_diseases: true,
        chronic_diseases: 'Asthma',
        has_health_insurance: true,
        profile: {
          id: 'p1',
          medical_history: 'Appendectomy 2019',
          allergies: 'Penicillin',
          blood_type: 'O+',
          notes: 'Prefers morning appointments',
          emergency_contact_name: 'Jane Doe',
          emergency_contact_phone: '+966500000000',
        },
      });

      it('strips the 4 clinical profile fields without clinical.records.read', async () => {
        customers.findOne.mockResolvedValueOnce(customerWithProfile());
        const res = await service.getDetails(TENANT, 'c1', false);
        expect(res.profile).not.toHaveProperty('medical_history');
        expect(res.profile).not.toHaveProperty('allergies');
        expect(res.profile).not.toHaveProperty('blood_type');
        expect(res.profile).not.toHaveProperty('notes');
      });

      it('KEEPS emergency_contact_name/phone without clinical.records.read (FR-H010e — same entity, non-clinical)', async () => {
        customers.findOne.mockResolvedValueOnce(customerWithProfile());
        const res = await service.getDetails(TENANT, 'c1', false);
        expect(res.profile).toMatchObject({
          emergency_contact_name: 'Jane Doe',
          emergency_contact_phone: '+966500000000',
        });
      });

      it('KEEPS Customer-level chronic-condition/insurance fields regardless of clinical access (they are not on CustomerProfile)', async () => {
        customers.findOne.mockResolvedValueOnce(customerWithProfile());
        const res = await service.getDetails(TENANT, 'c1', false);
        expect(res.has_chronic_diseases).toBe(true);
        expect(res.chronic_diseases).toBe('Asthma');
        expect(res.has_health_insurance).toBe(true);
      });

      it('returns every profile field, unstripped, WITH clinical.records.read', async () => {
        customers.findOne.mockResolvedValueOnce(customerWithProfile());
        const res = await service.getDetails(TENANT, 'c1', true);
        expect(res.profile).toMatchObject({
          medical_history: 'Appendectomy 2019',
          allergies: 'Penicillin',
          blood_type: 'O+',
          notes: 'Prefers morning appointments',
        });
      });

      it('does not crash on a customer with no profile row at all', async () => {
        customers.findOne.mockResolvedValueOnce({ id: 'c1', profile: null });
        await expect(
          service.getDetails(TENANT, 'c1', false),
        ).resolves.toMatchObject({ id: 'c1' });
      });
    });

    it('findOneOrThrow returns the customer', async () => {
      customers.findOne.mockResolvedValueOnce({ id: 'c1' });
      await expect(service.findOneOrThrow(TENANT, 'c1')).resolves.toEqual({
        id: 'c1',
      });
    });
  });

  // F-19 (Phase 2): a public booking is attached to an existing record only when the
  // phone AND the name match; anything else gets a record of its own.
  describe('findOrCreateForBooking — identity is not decided by the phone alone', () => {
    const PHONE = '966500123456';
    const existing = (over: Record<string, unknown> = {}) => ({
      id: 'c-existing',
      phone: PHONE,
      full_name: 'Sara Al-Otaibi',
      ...over,
    });
    let created: Record<string, unknown>[];

    beforeEach(() => {
      created = [];
      customers.count.mockResolvedValue(0);
      customers.save.mockImplementation(async (e: any) => {
        const row = { id: `c-new-${created.length + 1}`, ...e };
        created.push(row);
        return row;
      });
    });

    it('reuses the record when phone and name both match', async () => {
      customers.find.mockResolvedValueOnce([existing()]);
      const c = await service.findOrCreateForBooking(TENANT, {
        fullName: 'Sara Al-Otaibi',
        phone: PHONE,
      });
      expect(c.id).toBe('c-existing');
      expect(customers.save).not.toHaveBeenCalled();
    });

    it.each([
      ['case and spacing', '  sara   AL-otaibi '],
      ['a compatibility form of the same letters', 'Ｓara Al-Otaibi'],
    ])('recognises the same person despite %s', async (_label, typed) => {
      customers.find.mockResolvedValueOnce([existing()]);
      const c = await service.findOrCreateForBooking(TENANT, {
        fullName: typed,
        phone: PHONE,
      });
      expect(c.id).toBe('c-existing');
    });

    it('ignores Arabic diacritics and tatweel when comparing names', async () => {
      customers.find.mockResolvedValueOnce([existing({ full_name: 'محمد' })]);
      const c = await service.findOrCreateForBooking(TENANT, {
        fullName: 'مُحَمَّـد',
        phone: PHONE,
      });
      expect(c.id).toBe('c-existing');
    });

    it('creates a NEW record when the phone matches but the name does not — the existing patient is untouched', async () => {
      customers.find.mockResolvedValueOnce([existing()]);
      const c = await service.findOrCreateForBooking(TENANT, {
        fullName: 'Someone Else',
        phone: PHONE,
      });
      expect(c.id).not.toBe('c-existing');
      expect(created).toHaveLength(1);
      expect(created[0]).toMatchObject({
        full_name: 'Someone Else',
        // Persisted canonical: the bare WhatsApp-style spelling gains its "+".
        phone: `+${PHONE}`,
        source: 'public_ai',
      });
      expect(customers.update).not.toHaveBeenCalled();
    });

    it('never treats a missing name as a match — an unnamed record cannot be claimed by phone', async () => {
      customers.find.mockResolvedValueOnce([
        existing({ full_name: undefined }),
      ]);
      const noName = await service.findOrCreateForBooking(TENANT, {
        phone: PHONE,
      });
      expect(noName.id).not.toBe('c-existing');
      customers.find.mockResolvedValueOnce([
        existing({ full_name: undefined }),
      ]);
      const blankName = await service.findOrCreateForBooking(TENANT, {
        fullName: '   ',
        phone: PHONE,
      });
      expect(blankName.id).not.toBe('c-existing');
    });

    it('picks the record whose NAME matches when several patients share the number', async () => {
      customers.find.mockResolvedValueOnce([
        existing({ id: 'c-mother', full_name: 'Huda Salem' }),
        existing({ id: 'c-child', full_name: 'Adam Salem' }),
      ]);
      const c = await service.findOrCreateForBooking(TENANT, {
        fullName: 'Adam Salem',
        phone: PHONE,
      });
      expect(c.id).toBe('c-child');
    });

    it('looks only inside the tenant it was given, and only at a bounded number of rows', async () => {
      customers.find.mockResolvedValueOnce([]);
      await service.findOrCreateForBooking(TENANT, {
        fullName: 'Nadia',
        phone: PHONE,
      });
      expect(customers.find).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ tenant: { id: TENANT } }),
          take: 20,
        }),
      );
      // Same digit-based match as the staff "Add patient" path (CRM-DUP-01).
      expect(
        customers.find.mock.calls[0][0].where.phone.objectLiteralParameters,
      ).toEqual({
        digits: PHONE.replace(/\D/g, ''),
      });
    });

    it('stores NULL (no placeholder address) when no email is supplied — one phone may own several records', async () => {
      customers.find.mockResolvedValue([]);
      await service.findOrCreateForBooking(TENANT, {
        fullName: 'One',
        phone: PHONE,
      });
      await service.findOrCreateForBooking(TENANT, {
        fullName: 'Two',
        phone: PHONE,
        email: '   ',
      });
      expect(created).toHaveLength(2);
      for (const c of created) expect(c.email ?? null).toBeNull();
      expect(JSON.stringify(created)).not.toMatch(/\.internal/);
    });

    it('stores the address the visitor typed', async () => {
      customers.find.mockResolvedValue([]);
      await service.findOrCreateForBooking(TENANT, {
        fullName: 'Layla',
        phone: PHONE,
        email: 'layla@example.com',
      });
      expect(created[0].email).toBe('layla@example.com');
    });

    it('if the typed address belongs to another record it is not attached — the booking proceeds with NULL email', async () => {
      customers.find.mockResolvedValue([]);
      customers.save.mockRejectedValueOnce(
        Object.assign(new Error('duplicate key'), { code: '23505' }),
      );
      const c = await service.findOrCreateForBooking(TENANT, {
        fullName: 'Layla',
        phone: PHONE,
        email: 'taken@example.com',
      });
      expect(c.id).toBeTruthy();
      expect(created).toHaveLength(1);
      expect(created[0].email ?? null).toBeNull();
    });

    it('a concurrent insert of the SAME person is re-read rather than duplicated', async () => {
      const raced = existing({ id: 'c-raced', full_name: 'Omar' });
      customers.find.mockResolvedValueOnce([]); // first look: nobody
      // The racer committed first: create()'s check under the (tenant, phone) lock sees it and
      // refuses (CRM-DUP-01), and the booking re-reads it instead of failing or duplicating.
      customers.find.mockResolvedValueOnce([raced]);
      customers.find.mockResolvedValueOnce([raced]);
      const c = await service.findOrCreateForBooking(TENANT, {
        fullName: 'Omar',
        phone: PHONE,
      });
      expect(c.id).toBe('c-raced');
      expect(created).toHaveLength(0);
      expect(customers.save).not.toHaveBeenCalled();
    });

    it('a unique-key race on insert is still re-read rather than duplicated', async () => {
      customers.find.mockResolvedValueOnce([]); // first look: nobody
      customers.find.mockResolvedValueOnce([]); // check under the lock: nobody yet
      customers.save.mockRejectedValueOnce(
        Object.assign(new Error('duplicate key'), { code: '23505' }),
      );
      customers.find.mockResolvedValueOnce([
        existing({ id: 'c-raced', full_name: 'Omar' }),
      ]); // the racer's row
      const c = await service.findOrCreateForBooking(TENANT, {
        fullName: 'Omar',
        phone: PHONE,
      });
      expect(c.id).toBe('c-raced');
      expect(created).toHaveLength(0);
    });

    it('rethrows a failure that is not an address clash (no address was supplied)', async () => {
      customers.find.mockResolvedValue([]);
      customers.save.mockRejectedValueOnce(new Error('connection lost'));
      await expect(
        service.findOrCreateForBooking(TENANT, {
          fullName: 'Omar',
          phone: PHONE,
        }),
      ).rejects.toThrow('connection lost');
    });
  });

  // Spec 022 (T052): the clinic record for a family member a verified patient books for.
  describe('findOrCreateDependentCustomer', () => {
    const GUARDIAN = '+966512345678';
    const CHILD = {
      fullName: 'Lina Ali',
      dateOfBirth: '2018-02-01',
      gender: 'female',
      nationalId: '1000000008',
      nationalIdType: 'NATIONAL_ID' as const,
    };
    let created: Record<string, unknown>[];

    beforeEach(() => {
      created = [];
      customers.count.mockResolvedValue(0);
      customers.save.mockImplementation(async (e: any) => {
        const row = { id: `c-new-${created.length + 1}`, ...e };
        created.push(row);
        return row;
      });
    });

    it('finds the dependant by their document in this clinic first, and leaves that record as it is', async () => {
      customers.findOne
        .mockResolvedValueOnce({ id: 'c-doc' }) // the document lookup
        .mockResolvedValueOnce({ id: 'c-doc', full_name: 'L. Ali' });
      const c = await service.findOrCreateDependentCustomer(
        TENANT,
        CHILD,
        GUARDIAN,
      );
      expect(c.id).toBe('c-doc');
      expect(customers.findOne).toHaveBeenNthCalledWith(1, {
        where: { tenant: { id: TENANT }, national_id: '1000000008' },
      });
      expect(customers.save).not.toHaveBeenCalled();
      expect(customers.update).not.toHaveBeenCalled();
    });

    it("then uses the household rule on the guardian's phone and the dependant's name", async () => {
      customers.findOne.mockResolvedValue(null);
      customers.find.mockResolvedValueOnce([
        { id: 'c-guardian', phone: GUARDIAN, full_name: 'Sara Ali' },
        { id: 'c-child', phone: GUARDIAN, full_name: 'Lina Ali' },
      ]);
      const c = await service.findOrCreateDependentCustomer(
        TENANT,
        CHILD,
        GUARDIAN,
      );
      expect(c.id).toBe('c-child');
      expect(customers.save).not.toHaveBeenCalled();
    });

    it("otherwise opens a record with the dependant's details on the guardian's phone, document type included", async () => {
      customers.findOne.mockResolvedValue(null);
      customers.find.mockResolvedValue([]);
      const c = await service.findOrCreateDependentCustomer(
        TENANT,
        CHILD,
        GUARDIAN,
      );
      expect(created[0]).toMatchObject({
        full_name: 'Lina Ali',
        phone: GUARDIAN,
        gender: 'female',
        national_id: '1000000008',
        source: 'public_ai',
      });
      expect(customers.update).toHaveBeenCalledWith(
        { id: c.id },
        { national_id_type: 'NATIONAL_ID' },
      );
      expect(c.national_id_type).toBe('NATIONAL_ID');
    });

    it('a dependant without a document is matched by the household rule only', async () => {
      customers.find.mockResolvedValue([]);
      await service.findOrCreateDependentCustomer(
        TENANT,
        { fullName: 'Baby Ali', nationalId: null, nationalIdType: null },
        GUARDIAN,
      );
      expect(customers.findOne).not.toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ national_id: expect.anything() }),
        }),
      );
      expect(created[0]).toMatchObject({ full_name: 'Baby Ali' });
      expect(customers.update).not.toHaveBeenCalled();
    });

    it('a concurrent insert of the same person is re-read instead of failing the booking', async () => {
      customers.findOne
        .mockResolvedValueOnce(null)
        // create()'s own uniqueness pre-check sees the racing row...
        .mockResolvedValueOnce({ id: 'c-raced' })
        // ...and the retry finds it.
        .mockResolvedValueOnce({ id: 'c-raced' })
        .mockResolvedValueOnce({ id: 'c-raced', full_name: 'Lina Ali' });
      customers.find.mockResolvedValue([]);
      const c = await service.findOrCreateDependentCustomer(
        TENANT,
        CHILD,
        GUARDIAN,
      );
      expect(c.id).toBe('c-raced');
    });

    it('a plan cap is a real refusal, never retried', async () => {
      customers.findOne.mockResolvedValue(null);
      customers.find.mockResolvedValue([]);
      usage.withCountCap.mockRejectedValueOnce(
        new AppError(ErrorCode.USAGE_LIMIT_EXCEEDED),
      );
      await expect(
        service.findOrCreateDependentCustomer(TENANT, CHILD, GUARDIAN),
      ).rejects.toMatchObject({ code: ErrorCode.USAGE_LIMIT_EXCEEDED });
      // Looked up once, before the insert — no re-read after the refusal.
      expect(customers.find).toHaveBeenCalledTimes(1);
    });
  });

  describe('setInsuranceStatus', () => {
    it('writes has_health_insurance via a tenant-scoped targeted update', async () => {
      await service.setInsuranceStatus(TENANT, 'c1', true);
      expect(customers.update).toHaveBeenCalledWith(
        { id: 'c1', tenant: { id: TENANT } },
        { has_health_insurance: true },
      );
    });
  });

  describe('list / search', () => {
    /** Wires `customers.createQueryBuilder()` to return `getManyAndCount()`
     *  resolving to `[rows, total]` for exactly the next call. */
    function mockList(rows: unknown[], total: number) {
      const qb = createMockQueryBuilder();
      (qb as unknown as { getManyAndCount: jest.Mock }).getManyAndCount = jest
        .fn()
        .mockResolvedValue([rows, total]);
      customers.createQueryBuilder.mockReturnValueOnce(qb);
      return qb;
    }

    it('lists customers with an active filter and pagination', async () => {
      mockList([{ id: 'c1' }], 1);
      const res = await service.list(TENANT, {
        page: 1,
        limit: 10,
        isActive: true,
      } as any);
      expect(res).toEqual({
        data: [{ id: 'c1' }],
        total: 1,
        page: 1,
        limit: 10,
      });
    });

    // T044 — the mandatory per-site assertion set (identical result,
    // empty for non-match, empty for a foreign tenant, soft-delete
    // exclusion left to TypeORM rather than hand-written, statement count).
    it('returns an empty page when no customers match', async () => {
      mockList([], 0);
      const res = await service.list(TENANT, { page: 1, limit: 10 } as any);
      expect(res).toEqual({ data: [], total: 0, page: 1, limit: 10 });
    });

    it('scopes strictly by the FK column resolved from metadata — a foreign tenant id never widens the filter', async () => {
      const qb = mockList([], 0);
      await service.list('other-tenant', { page: 1, limit: 10 } as any);
      expect(qb.where).toHaveBeenCalledWith('c."tenantId" = :tenantId', {
        tenantId: 'other-tenant',
      });
    });

    it('never hand-writes a deleted_at predicate — soft-delete exclusion is TypeORM auto-injection, not a copy that could drift', async () => {
      const qb = mockList([{ id: 'c1' }], 1);
      await service.list(TENANT, { page: 1, limit: 10, isActive: true } as any);
      const allCalls = [...qb.where.mock.calls, ...qb.andWhere.mock.calls];
      expect(allCalls.some(([sql]) => /deleted_at/i.test(String(sql)))).toBe(
        false,
      );
    });

    it('issues exactly one query (createQueryBuilder, not findAndCount) with limit/offset, never skip/take', async () => {
      const qb = mockList([{ id: 'c1' }], 1);
      await service.list(TENANT, { page: 2, limit: 10, isActive: true } as any);

      expect(customers.createQueryBuilder).toHaveBeenCalledTimes(1);
      expect(customers.findAndCount).not.toHaveBeenCalled();
      expect(qb.getManyAndCount).toHaveBeenCalledTimes(1);
      expect(qb.limit).toHaveBeenCalledWith(10);
      expect(qb.offset).toHaveBeenCalledWith(10); // (page 2 - 1) * limit 10
      expect(qb.skip).not.toHaveBeenCalled();
      expect(qb.take).not.toHaveBeenCalled();
    });

    it('search builds an OR (name/email/phone/national_id) when a query term is present', async () => {
      customers.findAndCount.mockResolvedValueOnce([[{ id: 'c1' }], 1]);
      await service.search(TENANT, {
        page: 1,
        limit: 10,
        q: 'ali',
        tagIds: ['tag1'],
      } as any);
      const arg = customers.findAndCount.mock.calls[0][0];
      expect(Array.isArray(arg.where)).toBe(true);
      // name, WhatsApp name, email, phone, national_id (no digit branch: not phone-shaped)
      expect(arg.where).toHaveLength(5);
    });

    it('search finds a patient stored in E.164 by the national spelling staff type (05…)', async () => {
      customers.findAndCount.mockResolvedValueOnce([[], 0]);
      await service.search(TENANT, { page: 1, limit: 10, q: '050 123' } as any);
      const where = customers.findAndCount.mock.calls[0][0].where as any[];
      const digitBranch = where.find(
        (w) => w.phone?.type === 'raw' || w.phone?._type === 'raw',
      );
      expect(digitBranch).toBeDefined();
      // Trunk 0 dropped → "50123" is a substring of the digits of +96650123….
      expect(digitBranch.phone.objectLiteralParameters).toEqual({ phoneDigits: '%50123%' });
    });

    it('search matches the WhatsApp name and treats % and _ literally', async () => {
      customers.findAndCount.mockResolvedValueOnce([[], 0]);
      await service.search(TENANT, { page: 1, limit: 10, q: ' 50%_x ' } as any);
      const where = customers.findAndCount.mock.calls[0][0].where as any[];
      const wa = where.find((w) => 'whatsapp_name' in w);
      expect(wa.whatsapp_name.value).toBe('%50\\%\\_x%');
    });

    it('search matches national_id with the same partial ILIKE term as name/email/phone', async () => {
      customers.findAndCount.mockResolvedValueOnce([[{ id: 'c1' }], 1]);
      await service.search(TENANT, { page: 1, limit: 10, q: '29801' } as any);
      const where = customers.findAndCount.mock.calls[0][0].where as any[];

      const fieldOf = (w: any) =>
        ['full_name', 'whatsapp_name', 'email', 'phone', 'national_id'].find((f) => f in w);
      expect(where.map(fieldOf)).toEqual([
        'full_name',
        'whatsapp_name',
        'email',
        'phone',
        'phone', // digits-only branch: "29801" is phone-shaped too
        'national_id',
      ]);
      // Every ILIKE branch carries the identical parameterized term — no
      // per-field divergence, and the raw term is never interpolated.
      const ilikes = where.map((w) => w[fieldOf(w)!]).filter((t) => t.type === 'ilike');
      expect(ilikes).toHaveLength(5);
      expect(new Set(ilikes.map((t) => JSON.stringify(t))).size).toBe(1);
      expect(ilikes[4].value).toBe('%29801%');
    });

    it('search applies tenant, active and tag filters to the national_id branch exactly as to the others', async () => {
      customers.findAndCount.mockResolvedValueOnce([[], 0]);
      await service.search(TENANT, {
        page: 2,
        limit: 10,
        q: '29801',
        isActive: true,
        tagIds: ['tag1'],
      } as any);
      const arg = customers.findAndCount.mock.calls[0][0];
      for (const branch of arg.where as any[]) {
        expect(branch.tenant).toEqual({ id: TENANT });
        expect(branch.is_active).toBe(true);
        expect(branch.id).toBeDefined(); // tag filter = id IN (subquery)
        expect(branch.tags).toBeUndefined(); // never a join-relation where (prunes the joined tags)
      }
      // Pagination + ordering are untouched by the extra OR branch.
      expect(arg.skip).toBe(10);
      expect(arg.take).toBe(10);
      // `id` is the unique tiebreaker: rows tying on created_at must not repeat/skip across pages.
      expect(arg.order).toEqual({ created_at: 'DESC', id: 'DESC' });
    });

    it('search uses a single where object when no term is given', async () => {
      customers.findAndCount.mockResolvedValueOnce([[], 0]);
      await service.search(TENANT, { page: 1, limit: 10 } as any);
      const arg = customers.findAndCount.mock.calls[0][0];
      expect(Array.isArray(arg.where)).toBe(false);
    });

    // ── Own-patient confinement (doctor) ──────────────────────────────────
    describe('confined to own patients', () => {
      const STAFF = 'staff-own';
      const confined = { confined: true as const, staffId: STAFF };
      beforeEach(() => {
        // Appointment FK columns, resolved from entity metadata like the
        // tenant FK above (real names: appointments."customerId"/"tenantId"/"staffId").
        (customers as unknown as { manager: { connection: unknown } }).manager.connection = {
          getMetadata: () => ({
            tableName: 'appointments',
            findRelationWithPropertyPath: (path: string) => ({
              joinColumns: [{ databaseName: `${path}Id` }],
            }),
          }),
        };
      });

      it('list narrows IN THE QUERY to patients with an appointment with the own staff (so total + pages are confined too)', async () => {
        const qb = mockList([{ id: 'own' }], 1);
        await service.list(TENANT, { page: 1, limit: 10 } as any, confined);
        const own = qb.andWhere.mock.calls.find(([sql]) =>
          /EXISTS/.test(String(sql)),
        );
        expect(own).toBeDefined();
        const [sql, params] = own!;
        expect(sql).toContain('FROM "appointments" own_a');
        expect(sql).toContain('own_a."customerId" = c.id');
        expect(sql).toContain('own_a."tenantId" = :ownScopeTenantId');
        expect(sql).toContain('own_a."staffId" = :ownScopeStaffId');
        // A soft-deleted appointment grants nothing (the raw sub-select is not auto-filtered).
        expect(sql).toContain('own_a."deleted_at" IS NULL');
        expect(params).toEqual({
          ownScopeTenantId: TENANT,
          ownScopeStaffId: STAFF,
        });
      });

      it('list/search for a confined caller with NO StaffProfile return an empty page without querying', async () => {
        const none = { confined: true as const, staffId: null };
        await expect(
          service.list(TENANT, { page: 1, limit: 10 } as any, none),
        ).resolves.toEqual({ data: [], total: 0, page: 1, limit: 10 });
        await expect(
          service.search(TENANT, { page: 1, limit: 10, q: 'a' } as any, none),
        ).resolves.toEqual({ data: [], total: 0, page: 1, limit: 10 });
        expect(customers.createQueryBuilder).not.toHaveBeenCalled();
        expect(customers.findAndCount).not.toHaveBeenCalled();
      });

      it('search applies the confinement to EVERY OR branch, combined with the tag filter', async () => {
        customers.findAndCount.mockResolvedValueOnce([[], 0]);
        await service.search(
          TENANT,
          { page: 1, limit: 10, q: '29801', tagIds: ['tag1'] } as any,
          confined,
        );
        const where = customers.findAndCount.mock.calls[0][0].where as any[];
        expect(where.length).toBeGreaterThan(1);
        for (const branch of where) {
          const sql = branch.id.getSql('"C"."id"');
          expect(sql).toContain('customer_tag_relations');
          expect(sql).toContain('own_a."customerId" = "C"."id"');
          expect(sql).toContain(' AND ');
          expect(branch.id.objectLiteralParameters).toEqual({
            filterTagIds: ['tag1'],
            ownScopeTenantId: TENANT,
            ownScopeStaffId: STAFF,
          });
        }
      });

      it('search without a tag filter still confines', async () => {
        customers.findAndCount.mockResolvedValueOnce([[], 0]);
        await service.search(TENANT, { page: 1, limit: 10 } as any, confined);
        const where = customers.findAndCount.mock.calls[0][0].where as any;
        const sql = where.id.getSql('"C"."id"');
        expect(sql).not.toContain('customer_tag_relations');
        expect(sql).toMatch(/^EXISTS \(SELECT 1 FROM "appointments" own_a/);
      });

      it('unconfined callers get no own-patient clause at all (unchanged behaviour)', async () => {
        const qb = mockList([], 0);
        await service.list(TENANT, { page: 1, limit: 10 } as any, {
          confined: false,
        });
        expect(
          qb.andWhere.mock.calls.some(([sql]) => /EXISTS/.test(String(sql))),
        ).toBe(false);
        customers.findAndCount.mockResolvedValueOnce([[], 0]);
        await service.search(TENANT, { page: 1, limit: 10 } as any);
        expect(customers.findAndCount.mock.calls[0][0].where.id).toBeUndefined();
      });
    });
  });

  // Spec 022 (T054): the patient's own marketing choice from their ZiyaraBooking account.
  describe('setMarketingConsentFromPortal', () => {
    it('grants with source patient_portal and a timestamp', async () => {
      customers.findOne.mockResolvedValueOnce({
        id: 'c-1',
        marketing_opt_in: false,
        opted_out_at: null,
      });
      await expect(
        service.setMarketingConsentFromPortal(TENANT, 'c-1', true),
      ).resolves.toBe(true);
      expect(customers.update).toHaveBeenCalledWith(
        { id: 'c-1', tenant: { id: TENANT } },
        expect.objectContaining({
          marketing_opt_in: true,
          marketing_opt_in_source: 'patient_portal',
          marketing_opt_in_at: expect.any(Date),
        }),
      );
    });

    it('withdraws without touching the last grant date', async () => {
      customers.findOne.mockResolvedValueOnce({
        id: 'c-1',
        marketing_opt_in: true,
        opted_out_at: null,
      });
      await service.setMarketingConsentFromPortal(TENANT, 'c-1', false);
      expect(customers.update).toHaveBeenCalledWith(
        { id: 'c-1', tenant: { id: TENANT } },
        { marketing_opt_in: false },
      );
    });

    it('never lifts an opt-out sent by reply', async () => {
      customers.findOne.mockResolvedValueOnce({
        id: 'c-1',
        marketing_opt_in: false,
        opted_out_at: new Date(),
      });
      await expect(
        service.setMarketingConsentFromPortal(TENANT, 'c-1', true),
      ).rejects.toMatchObject({
        publicContext: { reason: 'MARKETING_STOPPED' },
      });
      expect(customers.update).not.toHaveBeenCalled();
    });

    it('writes nothing when the answer is unchanged or the record is gone', async () => {
      customers.findOne
        .mockResolvedValueOnce({
          id: 'c-1',
          marketing_opt_in: true,
          opted_out_at: null,
        })
        .mockResolvedValueOnce(null);
      await expect(
        service.setMarketingConsentFromPortal(TENANT, 'c-1', true),
      ).resolves.toBe(false);
      await expect(
        service.setMarketingConsentFromPortal(TENANT, 'c-2', true),
      ).resolves.toBe(false);
      expect(customers.update).not.toHaveBeenCalled();
    });
  });
});
