import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';

import { ProfessionalTitle } from '../../../entities/Staff/professional-title.enum';
import type { Type } from '@nestjs/common';

/**
 * DOCUMENTATION-ONLY response shapes of the Integration API.
 *
 * These classes are never instantiated at runtime: the controllers return the
 * plain objects built by `integration.mappers.ts`. They exist so the generated
 * OpenAPI document (and the in-app developer documentation built from it)
 * describes each response structurally instead of with a free-text sentence.
 *
 * Drift guard: `integration-response.dto.spec.ts` compares each class's property
 * list with the keys the matching mapper really returns, so adding or removing a
 * mapper field without updating this file fails a test.
 */

export class IntegrationServiceDto {
  @ApiProperty({ format: 'uuid' }) id!: string;
  @ApiProperty({ example: 'Initial consultation' }) name!: string;
  @ApiProperty({
    type: String,
    nullable: true,
    example: 'First visit and assessment.',
  })
  description!: string | null;
  @ApiProperty({ example: 30 }) durationMinutes!: number;
  @ApiProperty({
    example: 'FIXED',
    description: 'Pricing model of the service (FIXED or VARIABLE).',
  })
  pricingType!: string;
  @ApiProperty({
    type: Number,
    nullable: true,
    example: 250,
    description: 'Base price; null when the service is not priced.',
  })
  basePrice!: number | null;
  @ApiProperty({ example: true }) isActive!: boolean;
  @ApiProperty({ type: String, format: 'uuid', nullable: true }) categoryId!:
    | string
    | null;
  @ApiProperty({ type: String, nullable: true, example: 'Consultations' })
  categoryName!: string | null;
  @ApiProperty({ format: 'date-time', example: '2026-10-01T08:00:00.000Z' })
  createdAt!: string;
  @ApiProperty({ type: String, format: 'date-time', nullable: true })
  updatedAt!: string | null;
}

export class IntegrationBranchDto {
  @ApiProperty({ format: 'uuid' }) id!: string;
  @ApiProperty({ example: 'Riyadh - Olaya' }) name!: string;
  @ApiProperty({
    example: 'Asia/Riyadh',
    description: 'IANA time zone of the branch.',
  })
  timezone!: string;
  @ApiProperty({ example: true }) isActive!: boolean;
}

export class IntegrationStaffDto {
  @ApiProperty({ format: 'uuid' }) id!: string;
  @ApiProperty({ type: String, nullable: true, example: 'Dr. Huda Salem' })
  fullName!: string | null;
  @ApiProperty({
    type: String,
    nullable: true,
    example: 'Consultant',
    description: 'English label of `professionalTitle` (read-only).',
  })
  title!: string | null;
  @ApiProperty({
    enum: ProfessionalTitle,
    nullable: true,
    description: 'Grade of a medical provider; null for everyone else.',
  })
  professionalTitle!: ProfessionalTitle | null;
  @ApiProperty({ type: String, nullable: true }) bio!: string | null;
  @ApiProperty({ example: true }) isAvailableForBooking!: boolean;
  @ApiProperty({ format: 'date-time', example: '2026-10-01T08:00:00.000Z' })
  createdAt!: string;
}

export class IntegrationCustomerDto {
  @ApiProperty({ format: 'uuid' }) id!: string;
  @ApiProperty({ type: String, nullable: true, example: 'Amal Khan' })
  fullName!: string | null;
  @ApiProperty({ example: '+966500000001', description: 'E.164 phone number.' })
  phone!: string;
  @ApiProperty({ type: String, nullable: true, example: 'amal@example.com' })
  email!: string | null;
  @ApiProperty({ example: true }) isActive!: boolean;
  @ApiProperty({ format: 'date-time', example: '2026-10-01T08:00:00.000Z' })
  createdAt!: string;
  @ApiProperty({ type: String, format: 'date-time', nullable: true })
  updatedAt!: string | null;
}

export class IntegrationAppointmentDto {
  @ApiProperty({ format: 'uuid' }) id!: string;
  @ApiProperty({ format: 'date-time', example: '2026-11-20T09:00:00.000Z' })
  startAt!: string;
  @ApiProperty({ format: 'date-time', example: '2026-11-20T09:30:00.000Z' })
  endAt!: string;
  @ApiProperty({
    example: 'CONFIRMED',
    description: 'Lifecycle status. Read-only: an integration cannot set it.',
  })
  status!: string;
  @ApiProperty({
    example: 'PLATFORM',
    description: 'Where the appointment was created.',
  })
  source!: string;
  @ApiProperty({ format: 'uuid' }) branchId!: string;
  @ApiProperty({ format: 'uuid' }) staffId!: string;
  @ApiProperty({ format: 'uuid' }) customerId!: string;
  @ApiProperty({ format: 'date-time', example: '2026-11-01T08:00:00.000Z' })
  createdAt!: string;
  @ApiProperty({ type: String, format: 'date-time', nullable: true })
  updatedAt!: string | null;
}

export class IntegrationMeDto {
  @ApiProperty({ format: 'uuid' }) keyId!: string;
  @ApiProperty({
    type: String,
    nullable: true,
    example: 'zk_AbCdEfGh',
    description:
      'First characters of the key — safe to display. Never the key itself.',
  })
  keyPrefix!: string;
  @ApiProperty({ type: String, nullable: true, example: 'PMS connector' })
  name!: string | null;
  @ApiProperty({ type: String, nullable: true, example: 'Example Clinic' })
  tenantName!: string | null;
  @ApiProperty({
    type: [String],
    example: ['integration.services.read', 'integration.customers.write'],
  })
  scopes!: string[];
  @ApiProperty({ type: String, format: 'date-time', nullable: true })
  expiresAt!: string | null;
  @ApiProperty({ type: String, format: 'date-time', nullable: true })
  lastUsedAt!: string | null;
}

export class IntegrationAvailabilityWindowDto {
  @ApiProperty({
    example: '09:00',
    description: 'Window start, branch-local time.',
  })
  startTime!: string;
  @ApiProperty({
    example: '09:30',
    description: 'Window end, branch-local time.',
  })
  endTime!: string;
}

export class IntegrationDayShiftDto extends IntegrationAvailabilityWindowDto {
  @ApiProperty({
    type: [IntegrationAvailabilityWindowDto],
    description:
      'The parts of the shift inside the branch opening hours: two when the branch closes in between.',
  })
  windows!: IntegrationAvailabilityWindowDto[];
}

export class IntegrationDayWindowsDto {
  @ApiProperty({
    example: '2026-11-20',
    description: 'The requested branch-local calendar date.',
  })
  date!: string;
  @ApiProperty({ format: 'uuid' }) branchId!: string;
  @ApiPropertyOptional({ format: 'uuid' }) staffId?: string;
  @ApiProperty({
    example: 'Asia/Riyadh',
    description: 'The branch time zone the date and windows are expressed in.',
  })
  timezone!: string;
  @ApiProperty({ example: true }) available!: boolean;
  @ApiPropertyOptional({ description: 'Present on every unavailable day.' })
  reason?: string;
  @ApiPropertyOptional({ description: 'Stable machine-readable reason code.' })
  reasonCode?: string;
  @ApiProperty({
    type: [IntegrationDayShiftDto],
    description:
      'The working shifts of the day, one per shift configured in the clinic. Bookings are not subtracted; `windows` is the free time.',
  })
  shifts!: IntegrationDayShiftDto[];
  @ApiProperty({ type: [IntegrationAvailabilityWindowDto] })
  windows!: IntegrationAvailabilityWindowDto[];
}

/** Builds a named `{ data, total, page, limit }` page class for one item type (the name is the schema name). */
function pageOf<T>(item: Type<T>, name: string): Type<unknown> {
  class Page {
    data!: T[];
    total!: number;
    page!: number;
    limit!: number;
  }
  Object.defineProperty(Page, 'name', { value: name });
  ApiProperty({ type: [item] })(Page.prototype, 'data');
  ApiProperty({
    type: Number,
    example: 42,
    description: 'Total records matching the filter.',
  })(Page.prototype, 'total');
  ApiProperty({ type: Number, example: 1 })(Page.prototype, 'page');
  ApiProperty({ type: Number, example: 20 })(Page.prototype, 'limit');
  return Page;
}

export const IntegrationServicePage = pageOf(
  IntegrationServiceDto,
  'IntegrationServicePage',
);
export const IntegrationBranchPage = pageOf(
  IntegrationBranchDto,
  'IntegrationBranchPage',
);
export const IntegrationStaffPage = pageOf(
  IntegrationStaffDto,
  'IntegrationStaffPage',
);
export const IntegrationCustomerPage = pageOf(
  IntegrationCustomerDto,
  'IntegrationCustomerPage',
);
export const IntegrationAppointmentPage = pageOf(
  IntegrationAppointmentDto,
  'IntegrationAppointmentPage',
);
