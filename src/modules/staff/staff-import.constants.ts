import type { XlsxImportColumn } from '../../common/import/xlsx-row-parser';
import type { UploadPolicy } from '../storage/storage.constants';

/**
 * Excel team-member import. Same upload policy machinery as the customer and
 * service imports (`.xlsx` only, MIME + extension + magic-byte agreement); the
 * workbook is parsed in memory and never stored.
 */
export const STAFF_IMPORT_UPLOAD_POLICY: UploadPolicy = {
  name: 'Excel staff import',
  allowedTypes: [
    {
      mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      extensions: ['xlsx'],
    },
  ],
  requireMagicBytes: true,
  requireExtensionMatch: true,
};

function positiveNumberFromEnv(name: string, fallback: number): number {
  const raw = Number(process.env[name]);
  return Number.isFinite(raw) && raw > 0 ? raw : fallback;
}

export const STAFF_IMPORT_MAX_BYTES = positiveNumberFromEnv(
  'STAFF_IMPORT_MAX_BYTES',
  5 * 1024 * 1024,
);

/**
 * Data rows per import. Each row creates a user and a staff profile and sends
 * a credentials e-mail, so the cap is lower than the catalogue imports.
 */
export const STAFF_IMPORT_MAX_ROWS = positiveNumberFromEnv(
  'STAFF_IMPORT_MAX_ROWS',
  200,
);

export const STAFF_IMPORT_SCAN_ROW_CEILING = STAFF_IMPORT_MAX_ROWS * 20 + 1;

/**
 * Column header → `CreateStaffWithNewUserDto` field. Header matching is
 * case-insensitive and whitespace-trimmed; the first alias is canonical (used
 * in the template). Keep in sync with `StaffImportService.buildTemplate()`.
 */
export const STAFF_IMPORT_COLUMNS: readonly XlsxImportColumn[] = [
  { field: 'fullName', headers: ['full name', 'name'], required: true },
  { field: 'email', headers: ['email', 'e-mail'], required: true },
  { field: 'phone', headers: ['phone', 'mobile'], required: false },
  { field: 'role', headers: ['role'], required: false },
  {
    field: 'professionalTitle',
    headers: ['professional title', 'job title', 'title'],
    required: false,
  },
  {
    field: 'classifications',
    headers: ['classifications', 'classification'],
    required: false,
  },
  {
    field: 'employeeNumber',
    headers: ['employee number', 'employee no'],
    required: false,
  },
  {
    field: 'nationalId',
    headers: ['id number', 'national id'],
    required: false,
  },
  {
    field: 'nationalIdType',
    headers: ['document type', 'id type'],
    required: false,
  },
  { field: 'branch', headers: ['branch'], required: false },
] as const;
