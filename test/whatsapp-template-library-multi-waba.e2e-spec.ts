/**
 * HTTP e2e — central WhatsApp template library, provisioned per WABA.
 *
 * Real app, real Postgres + Redis; Meta is the jest mock from
 * `whatsapp-e2e-app.ts` (no real Meta call is ever made). Proves:
 *  - the library is one central catalog of 100 entries (50 families × ar/en)
 *    that every clinic sees;
 *  - a clinic's copies and Meta verdicts are tracked per WABA: the same entry
 *    on two WABAs of one clinic is two rows, and WABA A's approval never shows
 *    (or sends) on WABA B;
 *  - bulk adopt + submit is idempotent, sequential and stops on a Meta throttle;
 *  - status changes come only from Meta (signed webhook → worker), including
 *    rejection with its reason and the edit-and-resubmit path;
 *  - tenant isolation (IDOR) and permissions.
 */
// MUST be the first import — sets Meta env vars before AppModule loads.
import { TEST_META_ENV } from './utils/whatsapp-meta-env-configured.setup';
// Link buttons need an https APP_URL; CI has none (see the setup file). Also before AppModule.
import './utils/whatsapp-library-e2e-app-url.setup';

import request from 'supertest';
import { randomUUID } from 'node:crypto';
import { DataSource } from 'typeorm';

import {
  authHeader,
  cleanupTenant,
  createE2eApp,
  createOwnerFixture,
  grantSystemRole,
  signWebhookBody,
  type E2eApp,
  type OwnerFixture,
} from './utils/whatsapp-e2e-app';
import { WhatsappWebhookService } from '../src/modules/whatsapp/whatsapp-webhook.service';
import { TEMPLATE_LIBRARY } from '../src/modules/whatsapp/template-library/template-library.catalog';
import { AppError, ErrorCode } from '../src/common/errors';
import { User } from '../src/entities/Auth&RBAC/User';
import { Tenant } from '../src/entities/SaaS-Core/Tenant';

const API = '/api/v1';

/** The approved core set: 12 families × Arabic + English = 24 entries. */
const CORE_FAMILIES = [
  'appointment_confirmation',
  'appointment_reminder_24h',
  'appointment_reminder_same_day',
  'appointment_rescheduled',
  'appointment_cancelled',
  'appointment_missed',
  'post_visit_checkin',
  'followup_due_reminder',
  'clinic_special_offer',
  'patient_reengagement',
  'new_doctor_announcement',
  'ramadan_greeting',
];
const CORE_KEYS = TEMPLATE_LIBRARY.filter((d) =>
  CORE_FAMILIES.includes(d.family),
).map((d) => d.key);

const INSTALL = {
  phoneNumber: '+966501234567',
  offerUrl: 'https://clinic.example.test/offers',
};

describe('WhatsApp template library — per-WABA provisioning (HTTP e2e)', () => {
  let e2e: E2eApp;
  let ds: DataSource;
  let a: OwnerFixture;
  let b: OwnerFixture;
  let receptionistToken: string;
  let wabaA1: string;
  let wabaA2: string;
  let accA1: string;
  let accA2: string;
  let accB: string;

  const http = () => request(e2e.app.getHttpServer());

  const connect = async (fx: OwnerFixture, wabaId: string, code: string) => {
    const res = await http()
      .post(`${API}/whatsapp/onboarding/complete`)
      .set(...authHeader(fx.token))
      .send({ code, wabaId })
      .expect(200);
    return res.body.id as string;
  };

  const library = async (token: string, accountId?: string) =>
    (
      await http()
        .get(`${API}/whatsapp/templates/library`)
        .query(accountId ? { accountId } : {})
        .set(...authHeader(token))
        .expect(200)
    ).body as Array<Record<string, any>>;

  const bulk = (token: string, body: Record<string, unknown>) =>
    http()
      .post(`${API}/whatsapp/templates/library/bulk`)
      .set(...authHeader(token))
      .send(body);

  /** A signed Meta template-status webhook, ingested and then run by the worker path. */
  const metaTemplateEvent = async (
    wabaId: string,
    metaTemplateId: string,
    event: string,
    extra: Record<string, unknown> = {},
  ) => {
    const payload = JSON.stringify({
      object: 'whatsapp_business_account',
      entry: [
        {
          id: wabaId,
          time: Math.floor(Date.now() / 1000),
          changes: [
            {
              field: 'message_template_status_update',
              value: {
                event,
                message_template_id:
                  Number(metaTemplateId.replace(/\D/g, '')) || metaTemplateId,
                message_template_name: 'x',
                message_template_language: 'ar',
                reason: null,
                ...extra,
              },
            },
          ],
        },
      ],
    });
    const res = await http()
      .post(`${API}/whatsapp/webhooks/events`)
      .set('Content-Type', 'application/json')
      .set(
        'X-Hub-Signature-256',
        signWebhookBody(payload, TEST_META_ENV.META_APP_SECRET),
      )
      .send(payload)
      .expect(200);
    const processed = await e2e.app
      .get(WhatsappWebhookService)
      .processEvent(res.body.id);
    return processed;
  };

  /** Numeric ids, so the webhook's JSON-integer `message_template_id` round-trips. */
  let metaSeq = 900_000_000;

  beforeAll(async () => {
    e2e = await createE2eApp();
    ds = e2e.dataSource;
    a = await createOwnerFixture(e2e, 'lib-a');
    b = await createOwnerFixture(e2e, 'lib-b');

    // A receptionist of clinic A: may read templates, may not manage them.
    const users = ds.getRepository(User);
    const rec = await users.save(
      users.create({
        tenant: { id: a.tenantId } as Tenant,
        email: `rec-${randomUUID().slice(0, 8)}@example.test`,
        full_name: 'E2E Receptionist',
        is_active: true,
      }),
    );
    await grantSystemRole(e2e, rec.id, 'receptionist');
    receptionistToken = await e2e.jwt.signAsync(
      { sub: rec.id, tenantId: a.tenantId, type: 'access' },
      {
        secret: e2e.config.get<string>(
          'JWT_ACCESS_SECRET',
          'dev-access-secret',
        ),
        expiresIn: '15m',
      },
    );

    wabaA1 = `waba-a1-${a.tenantId.slice(0, 8)}`;
    wabaA2 = `waba-a2-${a.tenantId.slice(0, 8)}`;
    accA1 = await connect(a, wabaA1, 'code-a1');
    accA2 = await connect(a, wabaA2, 'code-a2');
    accB = await connect(b, `waba-b-${b.tenantId.slice(0, 8)}`, 'code-b');

    // Meta mock: a fresh numeric id per created template; edits accepted.
    e2e.metaGraph.createTemplate.mockImplementation(async () => ({
      id: String(++metaSeq),
      status: 'PENDING',
      category: undefined,
    }));
    (e2e.metaGraph as any).editTemplate = jest
      .fn()
      .mockResolvedValue(undefined);
    (e2e.metaGraph as any).getTemplate = jest
      .fn()
      .mockRejectedValue(new Error('read-back unavailable in this test'));
  }, 90_000);

  afterAll(async () => {
    await cleanupTenant(e2e, a.tenantId);
    await cleanupTenant(e2e, b.tenantId);
    await e2e.app.close();
  }, 30_000);

  beforeEach(() => e2e.metaGraph.createTemplate.mockClear());

  it('serves ONE central catalog of 100 entries (50 families × ar/en) to every clinic, nothing adopted yet', async () => {
    const forA = await library(a.token, accA1);
    const forB = await library(b.token);
    for (const list of [forA, forB]) {
      expect(list).toHaveLength(100);
      expect(new Set(list.map((e) => e.family)).size).toBe(50);
      expect(list.filter((e) => e.language === 'ar')).toHaveLength(50);
      expect(list.filter((e) => e.language === 'en')).toHaveLength(50);
      expect(new Set(list.map((e) => e.proposed_category))).toEqual(
        new Set(['UTILITY', 'MARKETING']),
      );
      expect(list.every((e) => e.adopted === null)).toBe(true);
    }
    // Content, variables and buttons are the catalog's, unchanged.
    const def = TEMPLATE_LIBRARY.find(
      (d) => d.key === 'appointment_confirmation',
    )!;
    const entry = forA.find((e) => e.key === 'appointment_confirmation')!;
    expect(entry).toMatchObject({
      name: def.name,
      language: def.language,
      body: def.body,
      proposed_category: def.proposedCategory,
      buttons: def.buttons.map((x) => ({ type: x.type, text: x.text })),
    });
    expect(entry.variables.length).toBeGreaterThan(0);
  });

  it('bulk adopt + submit provisions the 24 core templates on WABA A1 — status is Meta’s (pending), never approved', async () => {
    expect(CORE_KEYS).toHaveLength(24);
    const res = await bulk(a.token, {
      keys: CORE_KEYS,
      accountId: accA1,
      submit: true,
      ...INSTALL,
    }).expect(200);

    expect(res.body).toMatchObject({
      accountId: accA1,
      wabaId: wabaA1,
      submitRequested: true,
      stoppedReason: null,
    });
    // Any item that was not submitted is printed with its error.
    expect(
      res.body.items.filter((i: any) => i.outcome !== 'submitted'),
    ).toEqual([]);
    expect(
      res.body.items.every((i: any) => i.status === 'pending_review'),
    ).toBe(true);
    expect(e2e.metaGraph.createTemplate).toHaveBeenCalledTimes(24);
    for (const call of e2e.metaGraph.createTemplate.mock.calls)
      expect(call[0]).toBe(wabaA1);

    const rows = await ds.query(
      `SELECT waba_id, status, provider_template_id FROM whatsapp_templates
        WHERE "tenantId" = $1 AND library_key = ANY($2) AND deleted_at IS NULL`,
      [a.tenantId, CORE_KEYS],
    );
    expect(rows).toHaveLength(24);
    expect(
      rows.every((r: any) => r.waba_id === wabaA1 && r.provider_template_id),
    ).toBe(true);
    expect(rows.some((r: any) => r.status === 'approved')).toBe(false);
  });

  it('is idempotent: running the same batch again sends nothing to Meta', async () => {
    const res = await bulk(a.token, {
      keys: CORE_KEYS,
      accountId: accA1,
      submit: true,
      ...INSTALL,
    }).expect(200);
    expect(
      res.body.items.every((i: any) => i.outcome === 'already_submitted'),
    ).toBe(true);
    expect(e2e.metaGraph.createTemplate).not.toHaveBeenCalled();
  });

  it('two concurrent batches for the same entry produce ONE row and ONE Meta call', async () => {
    const key = 'birthday_greeting';
    expect(TEMPLATE_LIBRARY.some((d) => d.key === key)).toBe(true);
    const [r1, r2] = await Promise.all([
      bulk(a.token, {
        keys: [key],
        accountId: accA1,
        submit: true,
        ...INSTALL,
      }),
      bulk(a.token, {
        keys: [key],
        accountId: accA1,
        submit: true,
        ...INSTALL,
      }),
    ]);
    expect([r1.status, r2.status]).toEqual([200, 200]);
    expect(e2e.metaGraph.createTemplate).toHaveBeenCalledTimes(1);
    const rows = await ds.query(
      `SELECT id FROM whatsapp_templates WHERE "tenantId" = $1 AND library_key = $2 AND deleted_at IS NULL`,
      [a.tenantId, key],
    );
    expect(rows).toHaveLength(1);
  });

  it('WABA A2 of the same clinic has its own copies: A1’s templates are not shown, and the same names are submitted separately', async () => {
    const forA2 = await library(a.token, accA2);
    expect(forA2.every((e) => e.adopted === null)).toBe(true);

    const res = await bulk(a.token, {
      keys: ['appointment_confirmation', 'appointment_confirmation_en'],
      accountId: accA2,
      submit: true,
      ...INSTALL,
    }).expect(200);
    expect(res.body.items.map((i: any) => i.outcome)).toEqual([
      'submitted',
      'submitted',
    ]);
    expect(e2e.metaGraph.createTemplate.mock.calls.map((c) => c[0])).toEqual([
      wabaA2,
      wabaA2,
    ]);

    const rows = await ds.query(
      `SELECT waba_id FROM whatsapp_templates
        WHERE "tenantId" = $1 AND name = 'appointment_confirmation_ar' AND deleted_at IS NULL
        ORDER BY waba_id`,
      [a.tenantId],
    );
    expect(rows.map((r: any) => r.waba_id).sort()).toEqual(
      [wabaA1, wabaA2].sort(),
    );
  });

  it('Meta APPROVED on WABA A1 (signed webhook) approves only A1’s copy; A2’s stays pending and cannot send', async () => {
    const [onA1] = await ds.query(
      `SELECT id, provider_template_id FROM whatsapp_templates
        WHERE "tenantId" = $1 AND waba_id = $2 AND name = 'appointment_confirmation_ar'`,
      [a.tenantId, wabaA1],
    );
    const out = await metaTemplateEvent(
      wabaA1,
      onA1.provider_template_id,
      'APPROVED',
    );
    expect(out.processed).toBe(true);

    const a1 = (await library(a.token, accA1)).find(
      (e) => e.key === 'appointment_confirmation',
    )!;
    const a2 = (await library(a.token, accA2)).find(
      (e) => e.key === 'appointment_confirmation',
    )!;
    expect(a1.adopted.status).toBe('approved');
    expect(a2.adopted.status).toBe('pending_review');

    // A2's pending copy is not sendable.
    const pending = await http()
      .post(`${API}/whatsapp/templates/${a2.adopted.id}/send`)
      .set(...authHeader(a.token))
      .send({ accountId: accA2, toWaId: '966500000001' });
    expect(pending.status).toBe(422);

    // A1's approved copy cannot go out through a number on WABA A2.
    const mismatch = await http()
      .post(`${API}/whatsapp/templates/${a1.adopted.id}/send`)
      .set(...authHeader(a.token))
      .send({ accountId: accA2, toWaId: '966500000001' });
    expect(mismatch.status).toBe(422);
    expect(JSON.stringify(mismatch.body)).toContain('WABA_MISMATCH');
  });

  it('Meta REJECTED is mirrored with its reason; the clinic edits and resubmits; Meta’s next verdict is waited for', async () => {
    const [row] = await ds.query(
      `SELECT id, provider_template_id, components FROM whatsapp_templates
        WHERE "tenantId" = $1 AND waba_id = $2 AND name = 'appointment_missed_ar'`,
      [a.tenantId, wabaA1],
    );
    await metaTemplateEvent(wabaA1, row.provider_template_id, 'REJECTED', {
      reason: 'INVALID_FORMAT',
      rejection_info: {
        reason: 'INVALID_FORMAT',
        recommendation: 'Fix the variables',
      },
    });
    const entry = (await library(a.token, accA1)).find(
      (e) => e.key === 'appointment_missed',
    )!;
    expect(entry.adopted.status).toBe('rejected');
    expect(entry.adopted.rejected_reason).toContain('INVALID_FORMAT');
    expect(entry.adopted.readiness.ready).toBe(false);

    // Resubmit with the same (now corrected) body: Meta's edit API is called once.
    const body = row.components.components.find((c: any) => c.type === 'BODY');
    const res = await http()
      .post(`${API}/whatsapp/templates/${row.id}/resubmit`)
      .set(...authHeader(a.token))
      .send({
        components: [
          { type: 'BODY', text: body.text, example: body.example.body_text[0] },
        ],
      });
    if (res.status !== 200) throw new Error(JSON.stringify(res.body));
    expect(res.body.status).toBe('pending_review');
    expect((e2e.metaGraph as any).editTemplate).toHaveBeenCalledWith(
      row.provider_template_id,
      expect.any(String),
      expect.objectContaining({ components: expect.any(Array) }),
    );
  });

  it('a Meta throttle stops the batch; the remaining drafts are not attempted, and a later run sends only those', async () => {
    const keys = [
      'new_patient_welcome',
      'new_patient_welcome_en',
      'lab_results_ready',
    ];
    for (const k of keys)
      expect(TEMPLATE_LIBRARY.some((d) => d.key === k)).toBe(true);

    e2e.metaGraph.createTemplate
      .mockImplementationOnce(async () => ({
        id: String(++metaSeq),
        status: 'PENDING',
      }))
      .mockImplementationOnce(async () => {
        throw new AppError(ErrorCode.UNPROCESSABLE_ENTITY, {
          message: 'Meta rejected the request: rate limit',
          publicContext: {
            meta: {
              kind: 'rate_limited',
              retriable: true,
              httpStatus: 400,
              metaCode: 4,
            },
          },
        });
      });
    const first = await bulk(a.token, {
      keys,
      accountId: accA1,
      submit: true,
      ...INSTALL,
    }).expect(200);
    expect(first.body.stoppedReason).toBe('META_RATE_LIMITED');
    expect(first.body.items.map((i: any) => i.outcome)).toEqual([
      'submitted',
      'failed',
      'not_attempted',
    ]);
    expect(e2e.metaGraph.createTemplate).toHaveBeenCalledTimes(2);

    e2e.metaGraph.createTemplate.mockClear();
    const again = await bulk(a.token, {
      keys,
      accountId: accA1,
      submit: true,
      ...INSTALL,
    }).expect(200);
    expect(again.body.items.map((i: any) => i.outcome)).toEqual([
      'already_submitted',
      'submitted',
      'submitted',
    ]);
    expect(e2e.metaGraph.createTemplate).toHaveBeenCalledTimes(2);
  });

  describe('tenant isolation and permissions', () => {
    it('clinic B sees none of clinic A’s copies', async () => {
      const forB = await library(b.token);
      expect(forB.every((e) => e.adopted === null)).toBe(true);
    });

    it('clinic B cannot submit, resubmit or read clinic A’s template (404), nor aim a batch at A’s account (422)', async () => {
      const [row] = await ds.query(
        `SELECT id FROM whatsapp_templates WHERE "tenantId" = $1 LIMIT 1`,
        [a.tenantId],
      );
      await http()
        .get(`${API}/whatsapp/templates/${row.id}`)
        .set(...authHeader(b.token))
        .expect(404);
      const submit = await http()
        .post(`${API}/whatsapp/templates/${row.id}/submit`)
        .set(...authHeader(b.token));
      expect(submit.status).toBe(404);

      const res = await bulk(b.token, {
        keys: ['appointment_confirmation'],
        accountId: accA1,
        submit: true,
      });
      expect(res.status).toBe(422);
      expect(e2e.metaGraph.createTemplate).not.toHaveBeenCalled();
      const leaked = await ds.query(
        `SELECT 1 FROM whatsapp_templates WHERE "tenantId" = $1 AND waba_id = $2`,
        [b.tenantId, wabaA1],
      );
      expect(leaked).toHaveLength(0);
    });

    it('a status webhook for clinic A’s template never touches clinic B', async () => {
      await bulk(b.token, {
        keys: ['appointment_confirmation'],
        accountId: accB,
        submit: true,
        ...INSTALL,
      }).expect(200);
      const [onA1] = await ds.query(
        `SELECT provider_template_id FROM whatsapp_templates
          WHERE "tenantId" = $1 AND waba_id = $2 AND name = 'appointment_reminder_24h'`,
        [a.tenantId, wabaA1],
      );
      await metaTemplateEvent(wabaA1, onA1.provider_template_id, 'APPROVED');
      const bRows = await ds.query(
        `SELECT status FROM whatsapp_templates WHERE "tenantId" = $1`,
        [b.tenantId],
      );
      expect(bRows.every((r: any) => r.status === 'pending_review')).toBe(true);
    });

    it('a receptionist may browse the library but not adopt or submit (403)', async () => {
      await library(receptionistToken, accA1);
      const res = await bulk(receptionistToken, {
        keys: ['appointment_confirmation'],
        accountId: accA1,
        submit: true,
      });
      expect(res.status).toBe(403);
    });

    it('an unsigned (or wrongly signed) template webhook is refused', async () => {
      const payload = JSON.stringify({
        entry: [
          { id: wabaA1, time: Math.floor(Date.now() / 1000), changes: [] },
        ],
      });
      await http()
        .post(`${API}/whatsapp/webhooks/events`)
        .set('Content-Type', 'application/json')
        .set('X-Hub-Signature-256', 'sha256=' + '0'.repeat(64))
        .send(payload)
        .expect(401);
    });

    it('the database holds one row per (tenant, WABA, name, language) — the per-WABA key is enforced', async () => {
      const [dup] = await ds.query(
        `SELECT "tenantId", waba_id, name, language FROM whatsapp_templates
          WHERE "tenantId" = $1 AND waba_id = $2 LIMIT 1`,
        [a.tenantId, wabaA1],
      );
      await expect(
        ds.query(
          `INSERT INTO whatsapp_templates ("tenantId", waba_id, name, language, status)
           VALUES ($1, $2, $3, $4, 'draft')`,
          [dup.tenantId, dup.waba_id, dup.name, dup.language],
        ),
      ).rejects.toThrow(/UQ_whatsapp_templates_tenant_waba_name_language/);
    });
  });
});
