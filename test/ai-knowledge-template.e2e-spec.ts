/**
 * The custom-only knowledge template: a version 1 template upgrades without
 * losing anything, only custom information is indexed, and notes about services
 * and doctors follow the live records — real HTTP, real PostgreSQL, real
 * ingestion. Only the embedding provider is faked.
 */
import { randomUUID } from 'node:crypto';
import request from 'supertest';

import {
  createE2eApp,
  createOwnerFixture,
  authHeader,
  type E2eApp,
  type OwnerFixture,
} from './utils/whatsapp-e2e-app';
import { teardownTenants } from './utils/tenant-teardown';
import { PHYSICIAN_PROFILE } from './utils/medical-profile';
import { AiTrainingFileService } from '../src/modules/ai/ai-training-file.service';
import { KnowledgeContentCipher } from '../src/modules/ai/knowledge/knowledge-content-cipher.service';
import { AI_EMBEDDING_PROVIDER } from '../src/modules/ai/providers/ai-provider.interface';

const API = '/api/v1';

describe('AI knowledge template — real Postgres', () => {
  let e2e: E2eApp;
  let owner: OwnerFixture;
  let other: OwnerFixture;
  let files: AiTrainingFileService;
  let cipher: KnowledgeContentCipher;
  let serviceId: string;
  let doctorId: string;
  let foreignServiceId: string;
  let sourceId: string;

  const sql = (q: string, p: unknown[] = []) => e2e.dataSource.query(q, p);
  const insert = async (q: string, p: unknown[]): Promise<string> =>
    ((await sql(`${q} RETURNING id`, p)) as { id: string }[])[0].id;
  const http = () => request(e2e.app.getHttpServer());
  const data = (res: request.Response) => res.body?.data ?? res.body;
  const readTemplate = async (fixture = owner) =>
    data(
      await http()
        .get(`${API}/ai/knowledge/template`)
        .set(...authHeader(fixture.token))
        .expect(200),
    );
  const saveTemplate = (body: object) =>
    http()
      .put(`${API}/ai/knowledge/template`)
      .set(...authHeader(owner.token))
      .send(body)
      .expect(200);

  const addService = (tenantId: string, name: string, categoryId?: string) =>
    insert(
      `INSERT INTO services ("tenantId", name, public_slug, duration_minutes, base_price,
                             is_active, "categoryId")
       VALUES ($1, $2, $3, 30, 250, true, $4)`,
      [tenantId, name, `s-${randomUUID().slice(0, 12)}`, categoryId ?? null],
    );

  /** Every indexed chunk of the template, decrypted. */
  const indexed = async (): Promise<string> => {
    const rows = (await sql(
      `SELECT content FROM ai_knowledge_bases WHERE "tenantId" = $1 AND source_id = $2`,
      [owner.tenantId, sourceId],
    )) as { content: string }[];
    return rows.map((r) => cipher.open(r.content)).join('\n---\n');
  };

  /** Processing is in the background: wait for the index to say what we expect. */
  const eventually = async (done: (text: string) => boolean) => {
    let text = '';
    let status = '';
    for (let i = 0; i < 75; i += 1) {
      text = await indexed();
      [{ status }] = await sql(
        `SELECT status FROM ai_training_files WHERE id = $1`,
        [sourceId],
      );
      if (status === 'INDEXED' && done(text)) return text;
      await new Promise((r) => setTimeout(r, 200));
    }
    throw new Error(`Index did not settle (status=${status}):\n${text}`);
  };

  beforeAll(async () => {
    e2e = await createE2eApp();
    files = e2e.app.get(AiTrainingFileService);
    cipher = e2e.app.get(KnowledgeContentCipher);
    const embedder = e2e.moduleRef.get(AI_EMBEDDING_PROVIDER, {
      strict: false,
    });
    jest.spyOn(embedder, 'isConfigured').mockReturnValue(true);
    jest.spyOn(embedder, 'embed').mockImplementation((async (
      _tenantId: string,
      texts: string[],
    ) => ({
      vectors: texts.map(() => Array<number>(1536).fill(0.1)),
    })) as never);

    owner = await createOwnerFixture(e2e, 'kb-template');
    other = await createOwnerFixture(e2e, 'kb-template-other');

    serviceId = await addService(owner.tenantId, 'Teeth Cleaning');
    foreignServiceId = await addService(other.tenantId, 'Their Whitening');
    const hidden = await insert(
      `INSERT INTO service_categories ("tenantId", name, is_active) VALUES ($1, $2, false)`,
      [owner.tenantId, `Hidden ${randomUUID().slice(0, 6)}`],
    );
    await addService(owner.tenantId, 'Not Selected', hidden);

    const branchId = await insert(
      `INSERT INTO branches ("tenantId", name, timezone, is_active)
       VALUES ($1, 'Main', 'Asia/Riyadh', true)`,
      [owner.tenantId],
    );
    const userId = await insert(
      `INSERT INTO users ("tenantId", email, full_name, is_active) VALUES ($1, $2, 'Sara Ali', true)`,
      [owner.tenantId, `${randomUUID().slice(0, 12)}@private.test`],
    );
    doctorId = await insert(
      `INSERT INTO staff_profiles ("tenantId", user_id, public_slug, is_available_for_booking,
                                   is_medical_provider, professional_title)
       VALUES ($1, $2, $3, true, $4, $5)`,
      [
        owner.tenantId,
        userId,
        `dr-${randomUUID().slice(0, 12)}`,
        PHYSICIAN_PROFILE.is_medical_provider,
        PHYSICIAN_PROFILE.professional_title,
      ],
    );
    await sql(
      `INSERT INTO staff_schedules ("tenantId", "staffId", "branchId", day_of_week,
                                    start_time, end_time, is_active)
       VALUES ($1, $2, $3, 1, '08:00', '16:00', true)`,
      [owner.tenantId, doctorId, branchId],
    );

    // A template exactly as version 1 stored it (plaintext rows still read).
    sourceId = await insert(
      `INSERT INTO ai_training_files ("tenantId", file_name, file_url, file_type, file_size,
                                      status, source_text)
       VALUES ($1, 'Clinic knowledge template', '', 'TEMPLATE', 600, 'PENDING', $2)`,
      [
        owner.tenantId,
        JSON.stringify({
          clinic_name: 'Zebra Clinic',
          working_hours: 'Sun-Thu 9-5',
          cancellation_policy: 'Free up to 24h before.',
          services: [
            {
              name: 'teeth cleaning',
              price: '999 SAR',
              requirements: 'Brush first.',
            },
          ],
          doctors: [{ name: 'Dr. Sara Ali', experience: '12 years' }],
        }),
      ],
    );
  }, 120_000);

  afterAll(async () => {
    jest.restoreAllMocks();
    await teardownTenants(e2e.dataSource, [owner.tenantId, other.tenantId]);
    await e2e.app.close();
  }, 120_000);

  it('reads a version 1 template upgraded, linked to this clinic’s live records', async () => {
    const template = await readTemplate();
    expect(template.answers).toMatchObject({
      cancellation_policy: 'Free up to 24h before.',
      service_notes: [
        { service_id: serviceId, notes: 'Preparation: Brush first.' },
      ],
      doctor_notes: [{ staff_id: doctorId, notes: 'Experience: 12 years' }],
    });
    expect(template.legacy).toMatchObject({
      clinic_name: 'Zebra Clinic',
      working_hours: 'Sun-Thu 9-5',
      services: [{ price: '999 SAR' }],
    });
    expect(template.linkable).toEqual({
      services: [{ id: serviceId, name: 'Teeth Cleaning' }],
      doctors: [{ id: doctorId, name: 'Sara Ali' }],
    });
    const theirs = await readTemplate(other);
    expect(theirs.answers).toEqual({});
    expect(theirs.linkable.services).toEqual([
      { id: foreignServiceId, name: 'Their Whitening' },
    ]);
  });

  it('saves version 2, keeps the legacy answers, and indexes only custom information', async () => {
    const { answers } = await readTemplate();
    answers.service_notes.push({
      service_id: foreignServiceId,
      service: 'Their Whitening',
      notes: 'FOREIGN NOTE',
    });
    await saveTemplate({ answers });

    const text = await eventually((t) => t.includes('Brush first.'));
    expect(text).toContain('Service: Teeth Cleaning');
    expect(text).toContain('Doctor: Sara Ali');
    expect(text).toContain('Free up to 24h before.');
    expect(text).not.toMatch(
      /999 SAR|Zebra Clinic|Sun-Thu|FOREIGN NOTE|Their Whitening/,
    );

    const [row] = await sql(
      `SELECT source_text FROM ai_training_files WHERE id = $1`,
      [sourceId],
    );
    expect(row.source_text.startsWith('enc:v1:')).toBe(true);
    expect((await readTemplate()).legacy.clinic_name).toBe('Zebra Clinic');
  });

  it('follows a rename made through the services API', async () => {
    await http()
      .patch(`${API}/services/${serviceId}`)
      .set(...authHeader(owner.token))
      .send({ name: 'Deep Cleaning' })
      .expect(200);
    const text = await eventually((t) => t.includes('Service: Deep Cleaning'));
    expect(text).not.toContain('Teeth Cleaning');
  });

  it('stops using the note of a deactivated service, without deleting it', async () => {
    await http()
      .patch(`${API}/services/${serviceId}/deactivate`)
      .set(...authHeader(owner.token))
      .expect(200);
    await eventually((t) => !t.includes('Brush first.'));
    expect((await readTemplate()).answers.service_notes).toHaveLength(2);

    await http()
      .patch(`${API}/services/${serviceId}/activate`)
      .set(...authHeader(owner.token))
      .expect(200);
    await eventually((t) => t.includes('Brush first.'));
  });

  it('the sweep catches a change that announced nothing (a schedule removed)', async () => {
    await sql(
      `UPDATE staff_schedules SET is_active = false WHERE "staffId" = $1`,
      [doctorId],
    );
    await files.refreshStaleTemplates();
    const text = await eventually((t) => !t.includes('Experience: 12 years'));
    expect(text).toContain('Brush first.');
    // Nothing left to do: the next sweep neither rewrites nor re-embeds.
    await expect(files.refreshTemplate(owner.tenantId)).resolves.toBe(false);
  });

  it('deletes the legacy answers only when the owner asks', async () => {
    const { answers } = await readTemplate();
    await saveTemplate({ answers, clearLegacy: true });
    const template = await readTemplate();
    expect(template.legacy).toEqual({});
    expect(template.answers.cancellation_policy).toBe('Free up to 24h before.');
  });
});
