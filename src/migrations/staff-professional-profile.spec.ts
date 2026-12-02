import {
  PROFESSIONAL_TITLE_CASE_SQL,
  StaffProfessionalProfile1730188200000,
} from './1730188200000-StaffProfessionalProfile';

async function statements(direction: 'up' | 'down'): Promise<string[]> {
  const query = jest.fn(async () => []);
  await new StaffProfessionalProfile1730188200000()[direction]({
    query,
  } as never);
  return (query.mock.calls as unknown as Array<[string]>).map(([sql]) => sql);
}

describe('StaffProfessionalProfile migration', () => {
  it('tests consultant before specialist, and defaults to physician', () => {
    const consultant = PROFESSIONAL_TITLE_CASE_SQL.indexOf("'CONSULTANT'");
    const specialist = PROFESSIONAL_TITLE_CASE_SQL.indexOf("'SPECIALIST'");
    expect(consultant).toBeGreaterThan(-1);
    expect(consultant).toBeLessThan(specialist);
    expect(PROFESSIONAL_TITLE_CASE_SQL).toContain("ELSE 'PHYSICIAN'");
  });

  it('links staff and category through tenant-matched composite foreign keys', async () => {
    const create = (await statements('up')).find((s) =>
      s.includes('CREATE TABLE IF NOT EXISTS "staff_service_categories"'),
    );
    expect(create).toContain('FOREIGN KEY ("staffId", "tenantId")');
    expect(create).toContain('FOREIGN KEY ("categoryId", "tenantId")');
  });

  it('adds the parent unique keys before the table that references them', async () => {
    const sql = await statements('up');
    const at = (needle: string) => sql.findIndex((s) => s.includes(needle));
    const table = at('CREATE TABLE IF NOT EXISTS "staff_service_categories"');
    expect(at('UQ_staff_profiles_id_tenant')).toBeLessThan(table);
    expect(at('UQ_service_categories_id_tenant')).toBeLessThan(table);
  });

  it('grades only doctor accounts, and derives links only from assigned services', async () => {
    const sql = await statements('up');
    const grade = sql.find((s) => s.includes('UPDATE "staff_profiles"'));
    expect(grade).toContain(`r."slug" = 'doctor'`);
    const links = sql.find((s) =>
      s.includes('INSERT INTO "staff_service_categories"'),
    );
    expect(links).toContain('JOIN "staff_services"');
    expect(links).toContain('sp."is_medical_provider" = true');
    expect(links).toContain('ON CONFLICT');
  });

  // The previous image still serves (and is what a rollback runs) against this
  // schema, and it selects the legacy column.
  it('is expand-only: up() removes nothing the previous image reads', async () => {
    const sql = (await statements('up')).join('\n');
    expect(sql).not.toMatch(/\bDROP\s+(TABLE|COLUMN|CONSTRAINT)\b/i);
  });

  it('down() keeps the legacy title column and never overwrites its wording', async () => {
    const sql = await statements('down');
    expect(sql.join('\n')).not.toMatch(/(ADD|DROP) COLUMN[^,;]*"title"/);
    expect(sql.find((s) => s.includes('SET "title"'))).toContain(
      '"title" IS NULL',
    );
  });

  it('down() removes everything up() added', async () => {
    const sql = (await statements('down')).join('\n');
    for (const name of [
      'staff_service_categories',
      'UQ_service_categories_id_tenant',
      'UQ_staff_profiles_id_tenant',
      'CHK_staff_profiles_provider_title',
      'is_medical_provider',
      'professional_title',
      'staff_professional_title_enum',
    ]) {
      expect(sql).toContain(name);
    }
  });
});
