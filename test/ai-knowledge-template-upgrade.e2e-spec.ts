/**
 * The version 1 → 2 knowledge template backfill, followed by the worker sweep
 * that re-indexes it — real PostgreSQL, real access decisions, real ingestion.
 * Only the embedding provider is faked.
 */
import './utils/sales-self-env.setup';

import { randomUUID } from 'node:crypto';

import {
  createE2eApp,
  createOwnerFixture,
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
import { upgradeKnowledgeTemplates } from '../src/maintenance/knowledge-template-upgrade';
import { AiTrainingFileService } from '../src/modules/ai/ai-training-file.service';
import { AccessControlService } from '../src/modules/subscription-billing/access-control.service';
import { KnowledgeContentCipher } from '../src/modules/ai/knowledge/knowledge-content-cipher.service';
import { AI_EMBEDDING_PROVIDER } from '../src/modules/ai/providers/ai-provider.interface';

describe('AI knowledge template backfill — real Postgres', () => {
  let e2e: E2eApp;
  let files: AiTrainingFileService;
  let cipher: KnowledgeContentCipher;
  let withAi: OwnerFixture;
  let withoutAi: SubscribedOwnerFixture;
  let serviceId: string;
  let aiSource: string;
  let plainSource: string;

  const sql = (q: string, p: unknown[] = []) => e2e.dataSource.query(q, p);
  const insert = async (q: string, p: unknown[]): Promise<string> =>
    ((await sql(`${q} RETURNING id`, p)) as { id: string }[])[0].id;
  const row = async (id: string) =>
    (
      await sql(
        `SELECT status, error_code, chunk_count, source_text,
                updated_at::text AS updated_at
           FROM ai_training_files WHERE id = $1`,
        [id],
      )
    )[0];
  const indexed = async (tenantId: string, id: string): Promise<string> => {
    const chunks = (await sql(
      `SELECT content FROM ai_knowledge_bases WHERE "tenantId" = $1 AND source_id = $2`,
      [tenantId, id],
    )) as { content: string }[];
    return chunks.map((c) => cipher.open(c.content)).join('\n---\n');
  };
  const run = (apply: boolean, tenantId: string) =>
    upgradeKnowledgeTemplates(e2e.dataSource, cipher, { apply, tenantId });

  const version1 = (service: string) =>
    JSON.stringify({
      clinic_name: 'Zebra Clinic',
      cancellation_policy: 'Free up to 24h before.',
      services: [{ name: service, price: '999 SAR', requirements: 'Brush.' }],
      doctors: [{ name: 'Nobody Known', experience: '12 years' }],
    });

  /** A version 1 row as production holds it, with what it had indexed. */
  const addVersion1 = async (
    tenantId: string,
    status: string,
    errorCode: string | null,
  ) => {
    const id = await insert(
      `INSERT INTO ai_training_files ("tenantId", file_name, file_url, file_type, file_size,
                                      status, error_code, source_text)
       VALUES ($1, 'Clinic knowledge template', '', 'TEMPLATE', 600, $2, $3, $4)`,
      [tenantId, status, errorCode, cipher.seal(version1('teeth cleaning'))],
    );
    if (status === 'INDEXED') {
      await sql(
        `INSERT INTO ai_knowledge_bases ("tenantId", content, content_hash, source_type, source_id)
         VALUES ($1, $2, $3, 'training_file', $4)`,
        [tenantId, cipher.seal('Price: 999 SAR'), randomUUID(), id],
      );
    }
    return id;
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

    await setPaidMode(e2e);
    withAi = await createOwnerFixture(e2e, 'kb-backfill');
    await sql(
      `UPDATE tenants SET trial_started_at = clock_timestamp(),
              trial_ends_at = clock_timestamp() + interval '14 days' WHERE id = $1`,
      [withAi.tenantId],
    );
    e2e.moduleRef
      .get(AccessControlService, { strict: false })
      .invalidate(withAi.tenantId);
    withoutAi = await createSubscribedOwnerFixture(e2e, 'kb-backfill-plain');

    serviceId = await insert(
      `INSERT INTO services ("tenantId", name, public_slug, duration_minutes, base_price, is_active)
       VALUES ($1, 'Teeth Cleaning', $2, 30, 250, true)`,
      [withAi.tenantId, `s-${randomUUID().slice(0, 12)}`],
    );
    aiSource = await addVersion1(withAi.tenantId, 'INDEXED', null);
    plainSource = await addVersion1(
      withoutAi.tenantId,
      'PENDING',
      'AI_NOT_IN_PLAN',
    );
  }, 120_000);

  afterAll(async () => {
    jest.restoreAllMocks();
    await resetBillingMode(e2e);
    for (const tenantId of [withAi.tenantId, withoutAi.tenantId]) {
      await sql(`DELETE FROM ai_knowledge_bases WHERE "tenantId" = $1`, [
        tenantId,
      ]);
      await sql(`DELETE FROM ai_training_files WHERE "tenantId" = $1`, [
        tenantId,
      ]);
    }
    await cleanupSubscriptionFixture(
      e2e,
      withoutAi.tenantId,
      withoutAi.planId,
    ).catch(() => undefined);
    await cleanupTenant(e2e, withoutAi.tenantId).catch(() => undefined);
    await cleanupTenant(e2e, withAi.tenantId).catch(() => undefined);
    await e2e.app.close();
  }, 120_000);

  it('dry run counts what would change and writes nothing', async () => {
    const before = await row(aiSource);
    const report = await run(false, withAi.tenantId);
    expect(report.results).toEqual([
      {
        tenantId: withAi.tenantId,
        status: 'INDEXED',
        outcome: 'would-upgrade',
        serviceNotes: { linked: 1, unlinked: 0 },
        doctorNotes: { linked: 0, unlinked: 1 },
        legacyFields: 3,
      },
    ]);
    expect(JSON.stringify(report)).not.toMatch(/Brush|999|Zebra|12 years/);
    expect(await row(aiSource)).toEqual(before);
  });

  it('never rewrites a template that is being processed', async () => {
    await sql(
      `UPDATE ai_training_files SET status = 'PROCESSING' WHERE id = $1`,
      [aiSource],
    );
    const before = await row(aiSource);
    expect((await run(true, withAi.tenantId)).outcomes).toEqual({ busy: 1 });
    expect(await row(aiSource)).toEqual(before);
    await sql(`UPDATE ai_training_files SET status = 'INDEXED' WHERE id = $1`, [
      aiSource,
    ]);
  });

  it('upgrades only the clinic asked for, sealed, and marks it for re-indexing', async () => {
    const untouched = await row(plainSource);
    expect((await run(true, withAi.tenantId)).outcomes).toEqual({
      upgraded: 1,
    });
    const after = await row(aiSource);
    expect(after).toMatchObject({ status: 'PENDING', error_code: null });
    expect(after.source_text.startsWith('enc:v1:')).toBe(true);
    const stored = JSON.parse(cipher.open(after.source_text));
    expect(stored).toMatchObject({
      v: 2,
      answers: {
        cancellation_policy: 'Free up to 24h before.',
        service_notes: [{ service_id: serviceId }],
        doctor_notes: [{ doctor: 'Nobody Known' }],
      },
      legacy: { clinic_name: 'Zebra Clinic', services: [{ price: '999 SAR' }] },
    });
    expect(await row(plainSource)).toEqual(untouched);
    // The old index is replaced by the sweep, not dropped by this job.
    expect(await indexed(withAi.tenantId, aiSource)).toBe('Price: 999 SAR');
  });

  it('leaves a clinic without AI parked, with its template upgraded', async () => {
    const report = await run(true, withoutAi.tenantId);
    expect(report.results[0]).toMatchObject({
      status: 'WAITING_FOR_AI',
      outcome: 'upgraded',
    });
    const after = await row(plainSource);
    expect(after).toMatchObject({
      status: 'PENDING',
      error_code: 'AI_NOT_IN_PLAN',
    });
    expect(JSON.parse(cipher.open(after.source_text)).v).toBe(2);
  });

  it('is re-indexed by the worker sweep without the duplicated sections', async () => {
    await files.refreshStaleTemplates();

    expect(await row(aiSource)).toMatchObject({ status: 'INDEXED' });
    const text = await indexed(withAi.tenantId, aiSource);
    expect(text).toContain('Service: Teeth Cleaning');
    expect(text).toContain('Free up to 24h before.');
    expect(text).not.toMatch(/999 SAR|Zebra Clinic|Nobody Known/);

    expect(await row(plainSource)).toMatchObject({
      status: 'PENDING',
      error_code: 'AI_NOT_IN_PLAN',
      chunk_count: 0,
    });
    expect(await indexed(withoutAi.tenantId, plainSource)).toBe('');
  });

  it('changes nothing when run again, and reports how indexing went', async () => {
    const before = await row(aiSource);
    const report = await run(true, withAi.tenantId);
    expect(report.outcomes).toEqual({ 'already-current': 1 });
    expect(report.currentByStatus).toEqual({ INDEXED: 1 });
    expect(await row(aiSource)).toEqual(before);
    expect((await run(true, withoutAi.tenantId)).currentByStatus).toEqual({
      WAITING_FOR_AI: 1,
    });
  });
});
