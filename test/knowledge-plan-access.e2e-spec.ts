/**
 * Clinic knowledge is manageable on EVERY plan; running the AI is not —
 * real HTTP, real guards, real PostgreSQL.
 */
import './utils/sales-self-env.setup';

import request from 'supertest';

import {
  createE2eApp,
  createOwnerFixture,
  authHeader,
  cleanupTenant,
  type E2eApp,
  type OwnerFixture,
} from './utils/whatsapp-e2e-app';
import {
  createSubscribedOwnerFixture,
  cleanupSubscriptionFixture,
  setPaidMode,
  resetBillingMode,
  type SubscribedOwnerFixture,
} from './utils/subscription-e2e-fixtures';
import { AccessControlService } from '../src/modules/subscription-billing/access-control.service';

const API = '/api/v1';

describe('Knowledge access by plan — real Postgres', () => {
  let e2e: E2eApp;
  let access: AccessControlService;
  let plain: SubscribedOwnerFixture; // paid plan WITHOUT ai.assistant
  let other: SubscribedOwnerFixture;
  let locked: OwnerFixture;

  const sql = (q: string, p: unknown[] = []) => e2e.dataSource.query(q, p);
  const http = () => request(e2e.app.getHttpServer());
  const get = (token: string, path: string) =>
    http()
      .get(`${API}${path}`)
      .set(...authHeader(token));
  const post = (token: string, path: string, body: object) =>
    http()
      .post(`${API}${path}`)
      .set(...authHeader(token))
      .send(body);
  const data = (res: request.Response) => res.body?.data ?? res.body;
  const sourceRow = async (id: string) =>
    (
      await sql(
        `SELECT status, error_code, chunk_count FROM ai_training_files WHERE id = $1`,
        [id],
      )
    )[0];
  /** Background processing is fire-and-forget: wait for the row to settle. */
  const settled = async (
    id: string,
    done: (row: { status: string; error_code: string | null }) => boolean,
  ) => {
    for (let i = 0; i < 50; i += 1) {
      const row = await sourceRow(id);
      if (done(row)) return row;
      await new Promise((r) => setTimeout(r, 200));
    }
    return sourceRow(id);
  };

  beforeAll(async () => {
    e2e = await createE2eApp();
    access = e2e.moduleRef.get(AccessControlService, { strict: false });
    await setPaidMode(e2e);
    plain = await createSubscribedOwnerFixture(e2e, 'kb-plain');
    other = await createSubscribedOwnerFixture(e2e, 'kb-other');
    locked = await createOwnerFixture(e2e, 'kb-locked');
    await sql(
      `UPDATE tenants SET trial_started_at = clock_timestamp() - interval '14 days',
              trial_ends_at = clock_timestamp() - interval '1 day' WHERE id = $1`,
      [locked.tenantId],
    );
    access.invalidate(locked.tenantId);
  }, 90_000);

  afterAll(async () => {
    await resetBillingMode(e2e);
    for (const f of [plain, other]) {
      await sql(`DELETE FROM ai_training_files WHERE "tenantId" = $1`, [
        f.tenantId,
      ]);
      await sql(`DELETE FROM feature_flags WHERE "tenantId" = $1`, [
        f.tenantId,
      ]);
      await cleanupSubscriptionFixture(e2e, f.tenantId, f.planId).catch(
        () => undefined,
      );
      await cleanupTenant(e2e, f.tenantId).catch(() => undefined);
    }
    await cleanupTenant(e2e, locked.tenantId).catch(() => undefined);
    await e2e.app.close();
  }, 60_000);

  let sourceId: string;

  it('reads the overview and template, and says the assistant is not included', async () => {
    const overview = await get(plain.token, '/ai/knowledge/overview').expect(
      200,
    );
    expect(data(overview)).toMatchObject({
      assistantEntitled: false,
      sources: { awaitingPlan: 0 },
    });
    await get(plain.token, '/ai/knowledge/template').expect(200);
    await get(plain.token, '/ai/training-files').expect(200);
    await get(plain.token, '/ai/knowledge-bases').expect(200);
  });

  it('reads the clinic data summary, of its own clinic only', async () => {
    await sql(
      `INSERT INTO branches ("tenantId", name, timezone, is_active)
       VALUES ($1, 'Theirs', 'Asia/Riyadh', true)`,
      [other.tenantId],
    );
    const mine = await get(plain.token, '/ai/knowledge/clinic-data').expect(
      200,
    );
    expect(data(mine)).toMatchObject({
      services: { total: 0 },
      branches: { total: 0 },
      insurance: { configured: false },
    });
    const theirs = await get(other.token, '/ai/knowledge/clinic-data').expect(
      200,
    );
    expect(data(theirs).branches.total).toBe(1);
    await get(locked.token, '/ai/knowledge/clinic-data').expect(403);
    await http().get(`${API}/ai/knowledge/clinic-data`).expect(401);
  });

  it('saves the template', async () => {
    await http()
      .put(`${API}/ai/knowledge/template`)
      .set(...authHeader(plain.token))
      .send({ answers: { additional_info: 'Parking is behind the building.' } })
      .expect(200);
  });

  it('stores a text source and parks it unembedded', async () => {
    const res = await post(plain.token, '/ai/training-files/text', {
      title: 'Late policy',
      content: 'More than 17 minutes late means rebooking.',
    }).expect(201);
    sourceId = data(res).id;
    const row = await settled(
      sourceId,
      (r) => r.error_code === 'AI_NOT_IN_PLAN',
    );
    expect(row).toMatchObject({
      status: 'PENDING',
      error_code: 'AI_NOT_IN_PLAN',
    });
    const text = await get(
      plain.token,
      `/ai/training-files/${sourceId}/text`,
    ).expect(200);
    expect(data(text).content).toContain('17 minutes');
    const overview = await get(plain.token, '/ai/knowledge/overview').expect(
      200,
    );
    expect(data(overview).sources.awaitingPlan).toBeGreaterThanOrEqual(1);
  });

  it('keeps the plan file cap on a plan without AI', async () => {
    await sql(
      `UPDATE subscription_plans SET max_training_files = 1 WHERE id = $1`,
      [other.planId],
    );
    access.invalidate(other.tenantId);
    const res = await post(other.token, '/ai/training-files/text', {
      title: 'Too big',
      content: 'x'.repeat(200),
    }).expect(422);
    expect(JSON.stringify(res.body)).toContain('USAGE_LIMIT_EXCEEDED');
  });

  it("never exposes another clinic's source", async () => {
    await get(other.token, `/ai/training-files/${sourceId}`).expect(404);
    await get(other.token, `/ai/training-files/${sourceId}/text`).expect(404);
  });

  it.each([
    [
      'retrieval preview',
      () => post(plain.token, '/ai/knowledge/search', { query: 'late' }),
    ],
    ['prompts', () => get(plain.token, '/ai/prompts')],
    ['conversations', () => get(plain.token, '/ai/conversations')],
    ['analytics', () => get(plain.token, '/ai/handovers')],
  ])('still refuses AI work and other AI surfaces: %s', async (_name, call) => {
    const res = await call().expect(403);
    expect(JSON.stringify(res.body)).toContain('FEATURE_NOT_IN_PLAN');
  });

  it('still locks a clinic with no platform access', async () => {
    const res = await get(locked.token, '/ai/knowledge/overview').expect(403);
    expect(JSON.stringify(res.body)).toContain('NO_ACTIVE_SUBSCRIPTION');
    await post(locked.token, '/ai/training-files/text', {
      title: 't',
      content: 'c',
    }).expect(403);
  });

  it('resumes the parked source once the clinic gets AI', async () => {
    await sql(
      `INSERT INTO feature_flags ("tenantId", feature_key, is_enabled, source)
       VALUES ($1, 'ai.assistant', true, 'PLATFORM_ADMIN')`,
      [plain.tenantId],
    );
    access.invalidate(plain.tenantId);
    const overview = await get(plain.token, '/ai/knowledge/overview').expect(
      200,
    );
    expect(data(overview).assistantEntitled).toBe(true);
    // No embedding key in this environment: leaving the parked state is the proof.
    const row = await settled(
      sourceId,
      (r) => r.error_code !== 'AI_NOT_IN_PLAN' && r.status !== 'PROCESSING',
    );
    expect(row.error_code).not.toBe('AI_NOT_IN_PLAN');
    expect(['INDEXED', 'FAILED']).toContain(row.status);
  });

  it('lets the owner delete a source', async () => {
    await http()
      .delete(`${API}/ai/training-files/${sourceId}`)
      .set(...authHeader(plain.token))
      .expect(204);
  });
});
