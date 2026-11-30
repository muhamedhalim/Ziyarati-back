import { ArrayMaxSize, ArrayUnique, IsArray, IsBoolean, IsInt, IsOptional, IsString, Max, MaxLength, Min, ValidateIf } from 'class-validator';
import { BULK_IDS_MAX, MEDIUM_TEXT_MAX } from '../../../common/validators/limits';
import { ApiPropertyOptional } from '@nestjs/swagger';
import {
  IDENTITY_DOCUMENT_TYPES,
  type IdentityDocumentType,
  ValidIdentityDocumentType,
  ValidIdentityNumber,
} from '../../../common/validators/identity-document';

import { CUSTOM_ROLE_SENTINEL, ROLE } from '../../../rbac/rbac.constants';

/**
 * Updates mutable profile fields. `userId` is immutable (a profile is bound to
 * one user for life). Use the activate/deactivate endpoints for booking
 * availability toggling, though `isAvailableForBooking` is also accepted here.
 *
 * `roleSlug`/`permissionSlugs` are optional and independent of the profile
 * fields above: omit both to leave the account's role untouched. Changing the
 * role additionally requires `staff.manage` (checked in the service, not just
 * the controller-level `staff.update` guard) — see `StaffService.update`.
 */
export class UpdateStaffDto {
  @ApiPropertyOptional({ description: 'Professional title.', example: 'Lead Physiotherapist', maxLength: 255 })
  @IsOptional()
  @IsString()
  @MaxLength(255)
  title?: string;

  @ApiPropertyOptional({ description: 'Biography / profile description.', example: 'Specialises in sports rehabilitation.' })
  @IsOptional()
  @IsString()
  @MaxLength(MEDIUM_TEXT_MAX)
  bio?: string;

  @ApiPropertyOptional({
    description:
      'Storage key of a new/replacement avatar from `POST /uploads` (docType `staff-avatar`), or `null` to remove the current avatar. Omit entirely to leave it unchanged.',
    example: 'a1b2c3d4-0000-.../staff-avatar/8c2e0000-....jpg',
    maxLength: 1024,
    nullable: true,
  })
  @IsOptional()
  @ValidateIf((_object, value) => value !== null)
  @IsString()
  @MaxLength(1024)
  avatarStorageKey?: string | null;

  @ApiPropertyOptional({
    description:
      'Employee number. `null` (or empty) clears it; omit to leave unchanged.',
    maxLength: 50,
    nullable: true,
  })
  @IsOptional()
  @ValidateIf((_object, value) => value !== null)
  @IsString()
  @MaxLength(50)
  employeeNumber?: string | null;

  @ApiPropertyOptional({
    description:
      'Identity document number, validated with nationalIdType. `null` (or empty) clears it; omit to leave unchanged.',
    maxLength: 20,
    nullable: true,
  })
  @IsOptional()
  @ValidIdentityNumber()
  nationalId?: string | null;

  @ApiPropertyOptional({
    description:
      'Identity document type: NATIONAL_ID (10 digits, starts 1), IQAMA (10 digits, starts 2) or PASSPORT (5-20 letters/digits). Omit to keep the stored type; a passport always needs it. `null` clears it together with the number.',
    enum: IDENTITY_DOCUMENT_TYPES,
    example: 'NATIONAL_ID',
    nullable: true,
  })
  @IsOptional()
  @ValidIdentityDocumentType()
  nationalIdType?: IdentityDocumentType | null;

  @ApiPropertyOptional({
    description:
      'DEPRECATED and ignored. The gap between appointments is determined by the booked service duration; no per-staff buffer is applied. Still accepted for backward compatibility.',
    example: 0,
    minimum: 0,
    maximum: 240,
    deprecated: true,
  })
  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(240)
  bookingBufferMinutes?: number;

  @ApiPropertyOptional({
    description: 'Whether the staff member is currently bookable. Prefer the activate/deactivate endpoints for clarity.',
    example: true,
  })
  @IsOptional()
  @IsBoolean()
  isAvailableForBooking?: boolean;

  @ApiPropertyOptional({
    description:
      `Slug of the role to (re)assign — any of the tenant's own custom roles or a shared system role, fetched from \`GET /staff/assignable-roles\`. Omit entirely to leave the account's role unchanged. Pass the reserved value \`"${CUSTOM_ROLE_SENTINEL}"\` to synthesize/update a tenant-scoped custom role from \`permissionSlugs\` instead. Requires \`staff.manage\`; founding/platform/non-staff roles are rejected server-side regardless of what is sent.`,
    example: ROLE.RECEPTIONIST,
  })
  @IsOptional()
  @IsString()
  @MaxLength(100)
  roleSlug?: string;

  @ApiPropertyOptional({
    description:
      `Permission slugs to grant, used ONLY when \`roleSlug\` is \`"${CUSTOM_ROLE_SENTINEL}"\`. Every slug must already be a permission the CALLER holds. Must be non-empty when \`roleSlug\` is \`"${CUSTOM_ROLE_SENTINEL}"\`.`,
    example: ['appointments.read', 'customers.read'],
    type: [String],
  })
  @IsOptional()
  @IsArray()
  @ArrayUnique()
  @IsString({ each: true })
  @ArrayMaxSize(BULK_IDS_MAX)
  permissionSlugs?: string[];
}
