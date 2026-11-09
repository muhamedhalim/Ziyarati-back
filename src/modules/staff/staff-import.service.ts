import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { QueryFailedError, Repository } from 'typeorm';
import { plainToInstance } from 'class-transformer';
import { validate, ValidationError } from 'class-validator';

import { Branch } from '../../entities/SaaS-Core/Branch';
import { AppError, mapTypeOrmError } from '../../common/errors';
import {
  extractRow,
  loadExcelJs,
  parseXlsxRows,
  titleCase,
} from '../../common/import/xlsx-row-parser';
import {
  resolveIdentityDocument,
  type IdentityDocumentType,
} from '../../common/validators/identity-document';
import { ROLE } from '../../rbac/rbac.constants';
import type { UploadedFileLike } from '../storage/uploads.controller';
import { RolesService } from '../auth/roles.service';
import {
  CreateStaffWithNewUserDto,
  isTitleRequired,
} from './dto/create-staff-with-new-user.dto';
import { StaffService } from './staff.service';
import {
  STAFF_IMPORT_COLUMNS,
  STAFF_IMPORT_MAX_BYTES,
  STAFF_IMPORT_MAX_ROWS,
  STAFF_IMPORT_SCAN_ROW_CEILING,
  STAFF_IMPORT_UPLOAD_POLICY,
} from './staff-import.constants';

export interface StaffImportRowData {
  fullName?: string;
  email?: string;
  phone?: string;
  /** Role slug (resolved from the slug or the role's name). */
  roleSlug?: string;
  title?: string;
  employeeNumber?: string;
  nationalId?: string;
  nationalIdType?: string;
  /** Branch NAME as written in the sheet — resolved to an id server-side. */
  branch?: string;
}

export interface StaffImportRowResult {
  /** 1-based spreadsheet row number (header is row 1). */
  row: number;
  valid: boolean;
  errors: string[];
  data: StaffImportRowData;
  /** Valid row whose e-mail already appeared earlier in the same file. */
  duplicate?: boolean;
}

export interface StaffImportPreviewResult {
  totalRows: number;
  validCount: number;
  invalidCount: number;
  duplicateCount: number;
  rows: StaffImportRowResult[];
}

export interface StaffImportCommitResult {
  totalRows: number;
  imported: number;
  skipped: number;
  rejected: number;
  errors: { row: number; messages: string[] }[];
}

export interface StaffImportCaller {
  permissions: string[];
  userId?: string;
}

/**
 * Bulk team-member import from an uploaded `.xlsx`.
 *
 * Every column is a field of `CreateStaffWithNewUserDto` and every write goes
 * through `StaffService.createWithNewUser` — the very path of the "Add team
 * member" form — so roles, plan seat limits, branch rules, the receptionist
 * rule and the credentials e-mail are never re-implemented here. Passwords are
 * generated server-side and e-mailed to the member; they are NEVER part of the
 * response. Roles are matched against the roles THIS clinic may assign; a
 * branch is matched by name among THIS clinic's branches. E-mail uniqueness
 * across the platform is enforced at creation, and a clash is reported on its
 * row without revealing which clinic owns the address.
 */
@Injectable()
export class StaffImportService {
  private readonly logger = new Logger('StaffImportService');

  constructor(
    @InjectRepository(Branch)
    private readonly branches: Repository<Branch>,
    private readonly roles: RolesService,
    private readonly staff: StaffService,
  ) {}

  async validateFile(
    tenantId: string,
    file: UploadedFileLike | undefined,
  ): Promise<StaffImportPreviewResult> {
    return (await this.validateWithIds(tenantId, file)).preview;
  }

  /**
   * Re-parses and re-validates the file (a prior preview is never trusted),
   * then creates every valid, non-duplicate row. One row's failure is
   * reported, never allowed to abort the rows already written.
   */
  async commit(
    tenantId: string,
    file: UploadedFileLike | undefined,
    caller: StaffImportCaller,
  ): Promise<StaffImportCommitResult> {
    const { preview, branchIds } = await this.validateWithIds(tenantId, file);

    let imported = 0;
    let skipped = 0;
    const errors: { row: number; messages: string[] }[] = [];

    for (const row of preview.rows) {
      if (!row.valid) {
        errors.push({ row: row.row, messages: row.errors });
        continue;
      }
      if (row.duplicate) {
        skipped += 1;
        continue;
      }
      try {
        const dto = this.toDto(row.data, branchIds.get(row.row));
        await this.staff.createWithNewUser(
          tenantId,
          dto,
          caller.permissions,
          caller.userId,
        );
        imported += 1;
      } catch (err) {
        errors.push({
          row: row.row,
          messages: [this.messageFor(err, row.row)],
        });
      }
    }

    return {
      totalRows: preview.totalRows,
      imported,
      skipped,
      rejected: errors.length,
      errors,
    };
  }

  /** Downloadable `.xlsx` template (header row, one example row, an instructions sheet). */
  async buildTemplate(): Promise<Buffer> {
    const ExcelJS = loadExcelJs();
    const workbook = new ExcelJS.Workbook();

    const sheet = workbook.addWorksheet('Team members');
    sheet.addRow(STAFF_IMPORT_COLUMNS.map((c) => titleCase(c.headers[0])));
    sheet.getRow(1).font = { bold: true };
    sheet.addRow([
      'Sara Al-Amin',
      'sara@example.com',
      '+966509876543',
      'doctor',
      'Dermatologist',
      'EMP-001',
      '1012345678',
      'NATIONAL_ID',
      '',
    ]);
    sheet.columns.forEach((col) => {
      col.width = 24;
    });

    const notes = workbook.addWorksheet('Instructions');
    notes.addRow(['Column', 'Required', 'Notes']);
    notes.getRow(1).font = { bold: true };
    for (const c of STAFF_IMPORT_COLUMNS) {
      notes.addRow([
        titleCase(c.headers[0]),
        c.required ? 'Yes' : 'No',
        this.noteFor(c.field),
      ]);
    }
    notes.columns.forEach((col) => {
      col.width = 50;
    });

    return Buffer.from(await workbook.xlsx.writeBuffer());
  }

  // ── Validation ───────────────────────────────────────────────────────

  private toDto(
    data: StaffImportRowData,
    branchId: string | undefined,
  ): CreateStaffWithNewUserDto {
    return plainToInstance(CreateStaffWithNewUserDto, {
      email: data.email,
      fullName: data.fullName,
      phone: data.phone,
      roleSlug: data.roleSlug,
      title: data.title,
      employeeNumber: data.employeeNumber,
      nationalId: data.nationalId,
      nationalIdType: data.nationalIdType,
      branchIds: branchId ? [branchId] : undefined,
      primaryBranchId: branchId,
    });
  }

  private async validateWithIds(
    tenantId: string,
    file: UploadedFileLike | undefined,
  ): Promise<{
    preview: StaffImportPreviewResult;
    /** sheet row number → resolved branch id (only rows that named a branch). */
    branchIds: Map<number, string>;
  }> {
    const { headerIndex, dataRows } = await parseXlsxRows(file, {
      policy: STAFF_IMPORT_UPLOAD_POLICY,
      columns: STAFF_IMPORT_COLUMNS,
      maxBytes: STAFF_IMPORT_MAX_BYTES,
      maxRows: STAFF_IMPORT_MAX_ROWS,
      scanRowCeiling: STAFF_IMPORT_SCAN_ROW_CEILING,
    });

    const [assignable, branchList] = await Promise.all([
      this.roles.findAssignableForStaff(tenantId),
      this.branches.find({ where: { tenant: { id: tenantId } } }),
    ]);
    const roleByKey = new Map<string, string>();
    for (const r of assignable) {
      roleByKey.set(r.slug.toLowerCase(), r.slug);
      roleByKey.set(r.name.trim().toLowerCase(), r.slug);
    }
    const branchByName = new Map<string, Branch>();
    for (const b of branchList) {
      branchByName.set(b.name.trim().toLowerCase(), b);
    }

    const branchIds = new Map<number, string>();
    const rows: StaffImportRowResult[] = [];
    const seenEmails = new Set<string>();

    for (const { rowNumber, cells } of dataRows) {
      const errors: string[] = [];
      const raw = extractRow(headerIndex, cells);

      const data: StaffImportRowData = {
        fullName: raw.fullName,
        email: raw.email?.toLowerCase(),
        phone: raw.phone,
        title: raw.title,
        employeeNumber: raw.employeeNumber,
        nationalId: raw.nationalId?.toUpperCase(),
        nationalIdType: raw.nationalIdType
          ?.toUpperCase()
          .replace(/[\s-]+/g, '_'),
        branch: raw.branch,
      };

      // Role: by slug or by name; blank = receptionist (the form's default).
      const wanted = (raw.role ?? ROLE.RECEPTIONIST).trim().toLowerCase();
      const roleSlug = roleByKey.get(wanted);
      if (!roleSlug) {
        errors.push(
          `Role "${raw.role}" is not a role you can assign — use one of: ${[
            ...new Set(assignable.map((r) => r.slug)),
          ].join(', ')}`,
        );
      } else {
        data.roleSlug = roleSlug;
        // A receptionist has no job title: same rule as the form and the API.
        if (!isTitleRequired(roleSlug)) data.title = undefined;
      }

      // The exact resolver `createWithNewUser` applies: a Saudi 10-digit ID is
      // inferred, anything else needs an explicit type and a matching format.
      if (data.nationalId || data.nationalIdType) {
        const resolved = resolveIdentityDocument(
          { number: null, type: null },
          {
            number: data.nationalId,
            type: (data.nationalIdType as IdentityDocumentType) ?? undefined,
          },
        );
        if ('error' in resolved) errors.push(resolved.error);
        else if (resolved.value.type) data.nationalIdType = resolved.value.type;
      }

      if (roleSlug) {
        const classErrors = await validate(this.toDto(data, undefined));
        errors.push(...this.flattenErrors(classErrors));
      }

      if (data.branch) {
        const branch = branchByName.get(data.branch.trim().toLowerCase());
        if (!branch) {
          errors.push(`Branch "${data.branch}" does not exist in this clinic`);
        } else {
          branchIds.set(rowNumber, branch.id);
        }
      }

      const row: StaffImportRowResult = {
        row: rowNumber,
        valid: errors.length === 0,
        errors,
        data,
      };
      if (row.valid && data.email) {
        if (seenEmails.has(data.email)) row.duplicate = true;
        else seenEmails.add(data.email);
      }
      rows.push(row);
    }

    return {
      preview: {
        totalRows: rows.length,
        validCount: rows.filter((r) => r.valid && !r.duplicate).length,
        invalidCount: rows.filter((r) => !r.valid).length,
        duplicateCount: rows.filter((r) => r.valid && r.duplicate).length,
        rows,
      },
      branchIds,
    };
  }

  private flattenErrors(errors: ValidationError[]): string[] {
    const out: string[] = [];
    for (const err of errors) {
      if (err.constraints) out.push(...Object.values(err.constraints));
      if (err.children?.length) out.push(...this.flattenErrors(err.children));
    }
    return out;
  }

  private messageFor(err: unknown, row: number): string {
    if (err instanceof AppError) return err.message;
    if (err instanceof QueryFailedError) return mapTypeOrmError(err).message;
    this.logger.error(`Unexpected error importing row ${row}`, err as Error);
    return 'This row could not be imported due to an unexpected error.';
  }

  private noteFor(field: string): string {
    switch (field) {
      case 'fullName':
        return 'Full display name of the team member.';
      case 'email':
        return 'Must be unique on the platform. A temporary password is e-mailed to this address. Repeats inside the file are skipped.';
      case 'phone':
        return 'International format, e.g. +966509876543. Leave empty for none.';
      case 'role':
        return 'Role slug or name (e.g. receptionist, doctor, nurse). Empty = receptionist.';
      case 'title':
        return 'Required for every role except receptionist (ignored for receptionists).';
      case 'employeeNumber':
        return 'Optional internal employee number (up to 50 characters).';
      case 'nationalId':
        return 'National ID (10 digits starting 1), iqama (10 digits starting 2) or passport (5-20 letters/digits). Leave empty for none.';
      case 'nationalIdType':
        return 'NATIONAL_ID, IQAMA or PASSPORT. Optional for Saudi 10-digit IDs (detected); required for a passport.';
      case 'branch':
        return "Name of one of this clinic's branches. Leave empty for none.";
      default:
        return '';
    }
  }
}
