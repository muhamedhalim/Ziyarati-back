import { Test } from '@nestjs/testing';
import { DataSource } from 'typeorm';
import { getRepositoryToken } from '@nestjs/typeorm';
import { EventEmitter2 } from '@nestjs/event-emitter';

import { ServiceService } from './service.service';
import { ServiceCategoryService } from './service-category.service';
import { Service } from '../../entities/Services/Service';
import { AppointmentService as AppointmentServiceEntity } from '../../entities/Calendar&Appointments/AppointmentService';
import { StaffService as StaffServiceEntity } from '../../entities/Staff/StaffService';
import {
  createMockRepository,
  createMockEntityManager,
  createMockDataSource,
  MockRepository,
} from '../../../test/utils/mock-factories';

const TENANT = 't1';
const MAIN = '11111111-1111-4111-8111-111111111111';
const OTHER_MAIN = '22222222-2222-4222-8222-222222222222';
const SUB = '33333333-3333-4333-8333-333333333333';

describe('ServiceService — catalog selection (mainCategoryId)', () => {
  let service: ServiceService;
  let services: MockRepository;
  let categories: { findOneOrThrow: jest.Mock };

  const sub = (over: Record<string, unknown> = {}) => ({
    id: SUB,
    name: 'Teeth Whitening',
    is_active: true,
    parent_id: MAIN,
    parent: { id: MAIN, is_active: true },
    ...over,
  });

  beforeEach(async () => {
    services = createMockRepository();
    categories = { findOneOrThrow: jest.fn() };
    const dataSource = createMockDataSource(createMockEntityManager());
    dataSource.query.mockResolvedValue([]);
    const moduleRef = await Test.createTestingModule({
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
        { provide: ServiceCategoryService, useValue: categories },
        { provide: DataSource, useValue: dataSource },
        { provide: EventEmitter2, useValue: { emit: jest.fn() } },
      ],
    }).compile();
    service = moduleRef.get(ServiceService);
  });

  const body = (over: Record<string, unknown> = {}) =>
    ({
      name: 'client typed junk',
      durationMinutes: 30,
      categoryId: SUB,
      mainCategoryId: MAIN,
      ...over,
    }) as any;

  it('uses the subcategory name, not the client name, when the parent matches', async () => {
    categories.findOneOrThrow.mockResolvedValue(sub());
    services.findOne.mockResolvedValueOnce(null); // name unique
    services.save.mockResolvedValueOnce({ id: 's1' });
    services.findOne.mockResolvedValueOnce({ id: 's1' });

    await service.create(TENANT, body());

    expect(services.create).toHaveBeenCalledWith(
      expect.objectContaining({
        name: 'Teeth Whitening',
        category: { id: SUB },
      }),
    );
  });

  it.each([
    ['parent mismatch', { mainCategoryId: OTHER_MAIN }, sub()],
    ['not a subcategory', {}, sub({ parent_id: null, parent: null })],
    ['inactive subcategory', {}, sub({ is_active: false })],
    ['inactive parent', {}, sub({ parent: { id: MAIN, is_active: false } })],
  ])('rejects %s with 422 and saves nothing', async (_n, dtoOver, found) => {
    categories.findOneOrThrow.mockResolvedValue(found);
    await expect(service.create(TENANT, body(dtoOver))).rejects.toMatchObject({
      code: 'UNPROCESSABLE_ENTITY',
    });
    expect(services.save).not.toHaveBeenCalled();
  });

  it('rejects a main category without a subcategory', async () => {
    await expect(
      service.create(TENANT, body({ categoryId: undefined })),
    ).rejects.toBeDefined();
    expect(services.save).not.toHaveBeenCalled();
  });

  it('propagates not-found for a subcategory of another tenant', async () => {
    categories.findOneOrThrow.mockRejectedValue(new Error('not found'));
    await expect(service.create(TENANT, body())).rejects.toThrow('not found');
  });

  it('legacy payload (no mainCategoryId) keeps the typed name', async () => {
    categories.findOneOrThrow.mockResolvedValue(sub());
    services.findOne.mockResolvedValueOnce(null);
    services.save.mockResolvedValueOnce({ id: 's1' });
    services.findOne.mockResolvedValueOnce({ id: 's1' });
    await service.create(
      TENANT,
      body({ mainCategoryId: undefined, name: 'Custom' }),
    );
    expect(services.create).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'Custom' }),
    );
  });
});
