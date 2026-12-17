import { Test, TestingModule } from '@nestjs/testing';
import { DataSource } from 'typeorm';
import { getRepositoryToken } from '@nestjs/typeorm';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';

import { PROMOTION_REFUSAL, ServiceService } from './service.service';
import { ServiceCategoryService } from './service-category.service';
import { CreateServiceDto } from './dto/create-service.dto';
import { Service, PricingType } from '../../entities/Services/Service';
import { AppointmentService as AppointmentServiceEntity } from '../../entities/Calendar&Appointments/AppointmentService';
import { StaffService as StaffServiceEntity } from '../../entities/Staff/StaffService';
import {
  createMockRepository,
  createMockEntityManager,
  createMockDataSource,
  MockRepository,
  MockDataSource,
} from '../../../test/utils/mock-factories';

const TENANT = 't1';
const HOUR = 3_600_000;
const iso = (offsetMs: number) => new Date(Date.now() + offsetMs).toISOString();

/** Rejects with a 422 whose publicContext.reason is `reason`. */
async function expectRefusal(p: Promise<unknown>, reason: string) {
  await expect(p).rejects.toMatchObject({
    publicContext: expect.objectContaining({ reason }),
  });
}

describe('ServiceService — original price + scheduled offer', () => {
  let svc: ServiceService;
  let services: MockRepository;
  let dataSource: MockDataSource;

  beforeEach(async () => {
    services = createMockRepository();
    dataSource = createMockDataSource(createMockEntityManager());
    const moduleRef: TestingModule = await Test.createTestingModule({
      providers: [
        ServiceService,
        { provide: getRepositoryToken(Service), useValue: services },
        {
          provide: getRepositoryToken(AppointmentServiceEntity),
          useValue: createMockRepository(),
        },
        {
          provide: getRepositoryToken(StaffServiceEntity),
          useValue: createMockRepository(),
        },
        {
          provide: ServiceCategoryService,
          useValue: { findOneOrThrow: jest.fn() },
        },
        { provide: DataSource, useValue: dataSource },
        { provide: EventEmitter2, useValue: { emit: jest.fn() } },
      ],
    }).compile();
    svc = moduleRef.get(ServiceService);
  });

  /** create(): name-unique pre-check → slug query → save → reload. */
  function arrangeCreate() {
    services.findOne.mockResolvedValueOnce(null);
    dataSource.query.mockResolvedValueOnce([]);
    services.save.mockImplementationOnce(async (e: any) => ({
      ...e,
      id: 'svc-1',
    }));
  }

  it('creates a service with only an original price (no offer columns set)', async () => {
    arrangeCreate();
    services.findOne.mockResolvedValueOnce({
      id: 'svc-1',
      base_price: '500.00',
    });
    const out = await svc.create(TENANT, {
      name: 'Cleaning',
      durationMinutes: 30,
      basePrice: 500,
    } as any);

    const saved = services.save.mock.calls[0][0];
    expect(saved.base_price).toBe(500);
    expect(saved.promo_price).toBeUndefined();
    expect(out.effective_price).toBe(500);
    expect(out.promotion).toBeNull();
  });

  it('creates a service with an original AND an offer price; the original is kept as the base', async () => {
    arrangeCreate();
    const startsAt = iso(-HOUR);
    const endsAt = iso(24 * HOUR);
    services.findOne.mockResolvedValueOnce({
      id: 'svc-1',
      base_price: '500.00',
      promo_price: '400.00',
      promo_starts_at: new Date(startsAt),
      promo_ends_at: new Date(endsAt),
    });
    const out = await svc.create(TENANT, {
      name: 'Cleaning',
      durationMinutes: 30,
      basePrice: 500,
      promoPrice: 400,
      promoStartsAt: startsAt,
      promoEndsAt: endsAt,
    } as any);

    const saved = services.save.mock.calls[0][0];
    expect(saved.base_price).toBe(500);
    expect(saved.promo_price).toBe(400);
    expect(saved.promo_starts_at).toEqual(new Date(startsAt));
    expect(saved.promo_ends_at).toEqual(new Date(endsAt));
    expect(out.effective_price).toBe(400);
    expect(out.promotion?.state).toBe('ACTIVE');
  });

  it('rejects an offer price equal to or above the original price', async () => {
    arrangeCreate();
    await expectRefusal(
      svc.create(TENANT, {
        name: 'Cleaning',
        durationMinutes: 30,
        basePrice: 500,
        promoPrice: 500,
        promoStartsAt: iso(0),
        promoEndsAt: iso(HOUR),
      } as any),
      PROMOTION_REFUSAL.NOT_BELOW_BASE,
    );
    expect(services.save).not.toHaveBeenCalled();
  });

  it('rejects an offer price of zero or less (service layer AND DTO)', async () => {
    arrangeCreate();
    await expectRefusal(
      svc.create(TENANT, {
        name: 'Cleaning',
        durationMinutes: 30,
        basePrice: 500,
        promoPrice: 0,
        promoStartsAt: iso(0),
        promoEndsAt: iso(HOUR),
      } as any),
      PROMOTION_REFUSAL.NON_POSITIVE,
    );
    for (const promoPrice of [0, -5]) {
      const dto = plainToInstance(CreateServiceDto, {
        name: 'x',
        durationMinutes: 30,
        basePrice: 500,
        promoPrice,
      });
      expect(validateSync(dto).map((e) => e.property)).toContain('promoPrice');
    }
  });

  it('rejects an offer without a full duration', async () => {
    arrangeCreate();
    await expectRefusal(
      svc.create(TENANT, {
        name: 'Cleaning',
        durationMinutes: 30,
        basePrice: 500,
        promoPrice: 400,
        promoStartsAt: iso(0),
      } as any),
      PROMOTION_REFUSAL.INCOMPLETE,
    );
  });

  it('rejects an end before (or equal to) the start', async () => {
    arrangeCreate();
    await expectRefusal(
      svc.create(TENANT, {
        name: 'Cleaning',
        durationMinutes: 30,
        basePrice: 500,
        promoPrice: 400,
        promoStartsAt: iso(5 * HOUR),
        promoEndsAt: iso(HOUR),
      } as any),
      PROMOTION_REFUSAL.BAD_WINDOW,
    );
  });

  it('rejects an offer that has already ended', async () => {
    arrangeCreate();
    await expectRefusal(
      svc.create(TENANT, {
        name: 'Cleaning',
        durationMinutes: 30,
        basePrice: 500,
        promoPrice: 400,
        promoStartsAt: iso(-5 * HOUR),
        promoEndsAt: iso(-HOUR),
      } as any),
      PROMOTION_REFUSAL.ENDED,
    );
  });

  it('rejects a non-ISO date in the DTO', () => {
    const dto = plainToInstance(CreateServiceDto, {
      name: 'x',
      durationMinutes: 30,
      promoStartsAt: 'tomorrow',
      promoEndsAt: '2026-13-40',
    });
    const props = validateSync(dto).map((e) => e.property);
    expect(props).toEqual(
      expect.arrayContaining(['promoStartsAt', 'promoEndsAt']),
    );
  });

  it('rejects an offer on a VARIABLE-priced service', async () => {
    arrangeCreate();
    await expectRefusal(
      svc.create(TENANT, {
        name: 'Cleaning',
        durationMinutes: 30,
        pricingType: PricingType.VARIABLE,
        promoPrice: 400,
        promoStartsAt: iso(0),
        promoEndsAt: iso(HOUR),
      } as any),
      PROMOTION_REFUSAL.VARIABLE,
    );
  });

  describe('update', () => {
    const existing = (over: Partial<Service> = {}) => ({
      id: 'svc-1',
      name: 'Cleaning',
      pricing_type: PricingType.FIXED,
      base_price: '500.00',
      promo_price: null,
      promo_starts_at: null,
      promo_ends_at: null,
      ...over,
    });

    it('refuses an offer on a branch-priced service (D3)', async () => {
      services.findOne.mockResolvedValueOnce(existing());
      dataSource.query.mockResolvedValueOnce([
        { serviceId: 'svc-1', branchId: 'b1', price: '90.00' },
      ]); // isBranchPriced
      await expectRefusal(
        svc.update(TENANT, 'svc-1', {
          promoPrice: 400,
          promoStartsAt: iso(0),
          promoEndsAt: iso(HOUR),
        } as any),
        PROMOTION_REFUSAL.BRANCH_PRICED,
      );
      expect(services.save).not.toHaveBeenCalled();
    });

    it('promoPrice: null removes the offer but never touches the original price', async () => {
      services.findOne.mockResolvedValueOnce(
        existing({
          promo_price: 400 as never,
          promo_starts_at: new Date(),
          promo_ends_at: new Date(Date.now() + HOUR),
        }),
      );
      dataSource.query.mockResolvedValueOnce([]);
      services.findOne.mockResolvedValueOnce(existing());
      await svc.update(TENANT, 'svc-1', { promoPrice: null } as any);
      const saved = services.save.mock.calls[0][0];
      expect(saved).toMatchObject({
        promo_price: null,
        promo_starts_at: null,
        promo_ends_at: null,
      });
      expect(saved.base_price).toBe('500.00');
    });

    it('lowering the original price below a LIVE offer is refused', async () => {
      services.findOne.mockResolvedValueOnce(
        existing({
          promo_price: '400.00' as never,
          promo_starts_at: new Date(Date.now() - HOUR),
          promo_ends_at: new Date(Date.now() + HOUR),
        }),
      );
      dataSource.query.mockResolvedValueOnce([]);
      await expectRefusal(
        svc.update(TENANT, 'svc-1', { basePrice: 300 } as any),
        PROMOTION_REFUSAL.NOT_BELOW_BASE,
      );
    });

    it('lowering the original price below an EXPIRED offer drops the dead offer instead of failing', async () => {
      services.findOne.mockResolvedValueOnce(
        existing({
          promo_price: '400.00' as never,
          promo_starts_at: new Date(Date.now() - 5 * HOUR),
          promo_ends_at: new Date(Date.now() - HOUR),
        }),
      );
      dataSource.query.mockResolvedValueOnce([]);
      services.findOne.mockResolvedValueOnce(
        existing({ base_price: '300.00' as never }),
      );
      await svc.update(TENANT, 'svc-1', { basePrice: 300 } as any);
      expect(services.save.mock.calls[0][0]).toMatchObject({
        base_price: 300,
        promo_price: null,
      });
    });

    it('moving the window re-arms the boundary sweep (claim marker cleared)', async () => {
      services.findOne.mockResolvedValueOnce(
        existing({
          promo_price: '400.00' as never,
          promo_starts_at: new Date(Date.now() - 5 * HOUR),
          promo_ends_at: new Date(Date.now() - HOUR),
          promo_ended_processed_at: new Date(),
        }),
      );
      dataSource.query.mockResolvedValueOnce([]);
      services.findOne.mockResolvedValueOnce(existing());
      await svc.update(TENANT, 'svc-1', {
        promoStartsAt: iso(0),
        promoEndsAt: iso(2 * HOUR),
      } as any);
      expect(
        services.save.mock.calls[0][0].promo_ended_processed_at,
      ).toBeNull();
    });
  });
});
