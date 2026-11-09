import { Workbook } from 'exceljs';

import { StaffImportService } from './staff-import.service';
import { STAFF_IMPORT_COLUMNS } from './staff-import.constants';
import { AppError, ErrorCode } from '../../common/errors';
import type { UploadedFileLike } from '../storage/uploads.controller';

const XLSX_MIME =
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
const TENANT = 't1';
const BRANCH_ID = '11111111-1111-4111-8111-111111111111';

async function buildXlsx(rows: unknown[][]): Promise<UploadedFileLike> {
  const wb = new Workbook();
  const sheet = wb.addWorksheet('Sheet1');
  sheet.addRow(STAFF_IMPORT_COLUMNS.map((c) => c.headers[0]));
  rows.forEach((r) => sheet.addRow(r));
  const buffer = Buffer.from(await wb.xlsx.writeBuffer());
  return {
    originalname: 'team.xlsx',
    mimetype: XLSX_MIME,
    size: buffer.length,
    buffer,
  };
}

/** [fullName, email, phone, role, title, employeeNumber, nationalId, nationalIdType, branch] */
const row = (o: Partial<Record<string, unknown>> = {}): unknown[] => {
  const b: Record<string, unknown> = {
    fullName: 'Sara Ali',
    email: 'sara@clinic.co',
    phone: '',
    role: 'doctor',
    title: 'Dermatologist',
    employeeNumber: '',
    nationalId: '',
    nationalIdType: '',
    branch: '',
    ...o,
  };
  return STAFF_IMPORT_COLUMNS.map((c) => b[c.field]);
};

describe('StaffImportService', () => {
  const roles = {
    findAssignableForStaff: jest.fn(),
  };
  const branches = { find: jest.fn() };
  const staff = { createWithNewUser: jest.fn() };
  let service: StaffImportService;

  beforeEach(() => {
    jest.resetAllMocks();
    roles.findAssignableForStaff.mockResolvedValue([
      { slug: 'receptionist', name: 'Receptionist' },
      { slug: 'doctor', name: 'Doctor' },
    ]);
    branches.find.mockResolvedValue([{ id: BRANCH_ID, name: 'Main' }]);
    staff.createWithNewUser.mockResolvedValue({
      profile: {},
      temporaryPassword: 'secret',
    });
    service = new StaffImportService(
      branches as never,
      roles as never,
      staff as never,
    );
  });

  it('accepts a valid member row and maps it to the create-member DTO', async () => {
    const file = await buildXlsx([
      row({ branch: 'main', nationalId: '1012345678' }),
    ]);
    const preview = await service.validateFile(TENANT, file);
    expect(preview.validCount).toBe(1);
    expect(preview.rows[0].data).toMatchObject({
      email: 'sara@clinic.co',
      roleSlug: 'doctor',
      nationalIdType: 'NATIONAL_ID', // inferred like the form does
    });

    const result = await service.commit(TENANT, file, {
      permissions: ['staff.create'],
      userId: 'u1',
    });
    expect(result).toMatchObject({ imported: 1, rejected: 0 });
    const [tenant, dto, perms, actor] = staff.createWithNewUser.mock.calls[0];
    expect(tenant).toBe(TENANT);
    expect(dto).toMatchObject({
      email: 'sara@clinic.co',
      fullName: 'Sara Ali',
      roleSlug: 'doctor',
      title: 'Dermatologist',
      branchIds: [BRANCH_ID],
      primaryBranchId: BRANCH_ID,
    });
    expect(perms).toEqual(['staff.create']);
    expect(actor).toBe('u1');
    // The response never carries credentials.
    expect(JSON.stringify(result)).not.toContain('secret');
  });

  it('role may be given by name; blank means receptionist, which needs no job title', async () => {
    const file = await buildXlsx([
      row({ role: 'Doctor', email: 'a@x.co' }),
      row({ role: '', title: 'ignored', email: 'b@x.co' }),
    ]);
    const preview = await service.validateFile(TENANT, file);
    expect(preview.rows.map((r) => r.valid)).toEqual([true, true]);
    expect(preview.rows[1].data.roleSlug).toBe('receptionist');
    expect(preview.rows[1].data.title).toBeUndefined();
  });

  it('rejects: bad email, missing name, unknown role, doctor without title, unknown branch, passport without type', async () => {
    const file = await buildXlsx([
      row({ email: 'not-an-email' }),
      row({ fullName: '', email: 'b@x.co' }),
      row({ role: 'ceo', email: 'c@x.co' }),
      row({ title: '', email: 'd@x.co' }),
      row({ branch: 'Nowhere', email: 'e@x.co' }),
      row({ nationalId: 'AB123456', email: 'f@x.co' }),
    ]);
    const preview = await service.validateFile(TENANT, file);
    expect(preview.invalidCount).toBe(6);
    expect(preview.rows[2].errors.join()).toMatch(/not a role you can assign/);
    expect(preview.rows[3].errors.join()).toMatch(/title/i);
    expect(preview.rows[4].errors.join()).toMatch(/Branch "Nowhere"/);
    expect(preview.rows[5].errors.join()).toMatch(/nationalIdType is required/);

    const result = await service.commit(TENANT, file, { permissions: [] });
    expect(result.imported).toBe(0);
    expect(staff.createWithNewUser).not.toHaveBeenCalled();
  });

  it('a repeated e-mail inside the file is skipped, not created twice', async () => {
    const file = await buildXlsx([row(), row({ fullName: 'Other' })]);
    const result = await service.commit(TENANT, file, { permissions: [] });
    expect(result).toMatchObject({ imported: 1, skipped: 1, rejected: 0 });
    expect(staff.createWithNewUser).toHaveBeenCalledTimes(1);
  });

  it('one failing row (e.g. e-mail already used / seat limit) is reported without aborting the rest', async () => {
    staff.createWithNewUser
      .mockRejectedValueOnce(
        new AppError(ErrorCode.CONFLICT, { message: 'Email already in use' }),
      )
      .mockResolvedValueOnce({ profile: {}, temporaryPassword: 'x' });
    const file = await buildXlsx([row(), row({ email: 'other@x.co' })]);
    const result = await service.commit(TENANT, file, { permissions: [] });
    expect(result.imported).toBe(1);
    expect(result.errors).toEqual([
      { row: 2, messages: ['Email already in use'] },
    ]);
  });

  it('the template contains the member columns and no service columns', async () => {
    const buf = await service.buildTemplate();
    const wb = new Workbook();
    await wb.xlsx.load(buf as never);
    const header = (wb.getWorksheet('Team members')!.getRow(1).values as unknown[])
      .slice(1)
      .map(String);
    expect(header).toEqual(
      expect.arrayContaining(['Full Name', 'Email', 'Role', 'Job Title']),
    );
    expect(header.join()).not.toMatch(/duration|price|pricing/i);
  });
});
