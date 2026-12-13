import { Test, TestingModule } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';

import { WhatsappTemplateSyncService } from './whatsapp-template-sync.service';
import { MetaGraphClient } from './meta-graph.client';
import { WhatsappAccountResolver } from '../routing/whatsapp-account.resolver';
import { WhatsappTemplate } from '../../../entities/WhatsApp/WhatsappTemplate';
import { WhatsappAccount } from '../../../entities/WhatsApp/WhatsappAccount';
import { AppError, ErrorCode } from '../../../common/errors';
import { WHATSAPP_TEMPLATE_STATUS } from '../whatsapp.constants';
import {
  createMockQueryBuilder,
  createMockRepository,
  MockQueryBuilder,
  MockRepository,
} from '../../../../test/utils/mock-factories';

const TENANT = 't1';

const RESOLVED = {
  id: 'acc-1',
  wabaId: 'waba-1',
  accessToken: 'token-1',
  source: 'CUSTOM' as const,
  mode: 'CUSTOM' as const,
};

describe('WhatsappTemplateSyncService', () => {
  let service: WhatsappTemplateSyncService;
  let templates: MockRepository;
  let accounts: MockRepository;
  let qb: MockQueryBuilder;
  let graph: { listTemplates: jest.Mock; debugToken: jest.Mock };
  let resolver: { byId: jest.Mock; forTenant: jest.Mock };

  beforeEach(async () => {
    templates = createMockRepository();
    accounts = createMockRepository();
    templates.create.mockImplementation((v: object) => ({ ...v }));
    templates.save.mockImplementation(async (v: object) => v);
    qb = createMockQueryBuilder();
    qb.execute.mockResolvedValue({ affected: 1 });
    templates.createQueryBuilder.mockReturnValue(qb);
    graph = {
      listTemplates: jest.fn().mockResolvedValue([]),
      debugToken: jest.fn(),
    };
    resolver = {
      byId: jest.fn().mockResolvedValue(RESOLVED),
      forTenant: jest.fn().mockResolvedValue(RESOLVED),
    };

    const moduleRef: TestingModule = await Test.createTestingModule({
      providers: [
        WhatsappTemplateSyncService,
        { provide: getRepositoryToken(WhatsappTemplate), useValue: templates },
        { provide: getRepositoryToken(WhatsappAccount), useValue: accounts },
        { provide: MetaGraphClient, useValue: graph },
        { provide: WhatsappAccountResolver, useValue: resolver },
      ],
    }).compile();
    service = moduleRef.get(WhatsappTemplateSyncService);
  });

  afterEach(() => jest.clearAllMocks());

  const remote = (over: Partial<Record<string, unknown>> = {}) => ({
    id: 'meta-tpl-1',
    name: 'appointment_reminder',
    language: 'ar',
    status: 'APPROVED',
    category: 'UTILITY',
    ...over,
  });

  describe('account selection', () => {
    it('uses the tenant default when no account is named', async () => {
      await service.syncAccount(TENANT);
      expect(resolver.forTenant).toHaveBeenCalledWith(TENANT);
    });

    it('uses the named account when given (tenant-scoped by the resolver)', async () => {
      await service.syncAccount(TENANT, 'acc-9');
      expect(resolver.byId).toHaveBeenCalledWith(TENANT, 'acc-9');
    });

    it('fails when the account has no connected WABA', async () => {
      resolver.forTenant.mockResolvedValueOnce({
        ...RESOLVED,
        wabaId: undefined,
      });

      await expect(service.syncAccount(TENANT)).rejects.toMatchObject({
        code: ErrorCode.UNPROCESSABLE_ENTITY,
      });
    });
  });

  describe('upsert', () => {
    it('creates a new template and stamps the WABA it came from', async () => {
      graph.listTemplates.mockResolvedValueOnce([remote()]);
      templates.findOne.mockResolvedValue(null);

      const result = await service.syncAccount(TENANT);

      expect(result).toMatchObject({ fetched: 1, created: 1, updated: 0 });
      expect(templates.save).toHaveBeenCalledWith(
        expect.objectContaining({
          provider_template_id: 'meta-tpl-1',
          // Campaigns match template↔account on this; it must be stored.
          waba_id: 'waba-1',
          status: WHATSAPP_TEMPLATE_STATUS.APPROVED,
        }),
      );
    });

    it("matches on Meta's id first, so a RENAME updates instead of duplicating", async () => {
      graph.listTemplates.mockResolvedValueOnce([
        remote({ name: 'renamed_in_meta' }),
      ]);
      templates.findOne.mockResolvedValueOnce({
        id: 'local-1',
        name: 'old_name',
      });

      const result = await service.syncAccount(TENANT);

      expect(result).toMatchObject({ created: 0, updated: 1 });
      expect(templates.save).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'local-1', name: 'renamed_in_meta' }),
      );
    });

    it('adopts a pre-sync local row by (name, language) instead of colliding', async () => {
      graph.listTemplates.mockResolvedValueOnce([remote()]);
      templates.findOne
        .mockResolvedValueOnce(null) // no provider-id match
        .mockResolvedValueOnce({ id: 'local-legacy' }); // name+language match

      await service.syncAccount(TENANT);

      // UNIQUE(tenant, name, language) would reject an insert here.
      expect(templates.save).toHaveBeenCalledWith(
        expect.objectContaining({
          id: 'local-legacy',
          provider_template_id: 'meta-tpl-1',
        }),
      );
    });

    it('the name fallback is scoped to THIS WABA — another WABA’s same-named template is never taken over', async () => {
      graph.listTemplates.mockResolvedValueOnce([remote()]);
      templates.findOne
        .mockResolvedValueOnce(null) // no provider-id match
        .mockResolvedValueOnce(null) // nothing of that name on waba-1
        .mockResolvedValueOnce(null); // no WABA-less draft either

      const result = await service.syncAccount(TENANT);

      const nameLookup = templates.findOne.mock.calls[1][0];
      expect(nameLookup.where).toMatchObject({
        tenant: { id: TENANT },
        waba_id: 'waba-1',
        name: 'appointment_reminder',
        language: 'ar',
      });
      // A NEW row for waba-1: the other WABA's row (and its verdict) is untouched.
      expect(result).toMatchObject({ created: 1, updated: 0 });
      expect(templates.save).toHaveBeenCalledWith(
        expect.not.objectContaining({ id: expect.anything() }),
      );
    });

    it('takes over a never-submitted, WABA-less draft of this account (the clinic’s own copy)', async () => {
      graph.listTemplates.mockResolvedValueOnce([remote()]);
      templates.findOne
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce({
          id: 'draft-1',
          whatsapp_account: { id: 'acc-1' },
        });

      await service.syncAccount(TENANT);
      expect(templates.save).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'draft-1', waba_id: 'waba-1' }),
      );
    });

    it('does not take over a WABA-less draft meant for ANOTHER account', async () => {
      graph.listTemplates.mockResolvedValueOnce([remote()]);
      templates.findOne
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce({
          id: 'draft-other',
          whatsapp_account: { id: 'acc-2' },
        });

      const result = await service.syncAccount(TENANT);
      expect(result).toMatchObject({ created: 1 });
      expect(templates.save).not.toHaveBeenCalledWith(
        expect.objectContaining({ id: 'draft-other' }),
      );
    });

    it('stamps last_synced_at on the account', async () => {
      await service.syncAccount(TENANT);
      expect(accounts.update).toHaveBeenCalledWith(
        { id: 'acc-1' },
        expect.objectContaining({ last_synced_at: expect.any(Date) }),
      );
    });
  });

  describe('status mapping (Meta always wins)', () => {
    it.each([
      ['APPROVED', WHATSAPP_TEMPLATE_STATUS.APPROVED],
      ['REJECTED', WHATSAPP_TEMPLATE_STATUS.REJECTED],
      ['PAUSED', WHATSAPP_TEMPLATE_STATUS.PAUSED],
      ['LIMIT_EXCEEDED', WHATSAPP_TEMPLATE_STATUS.PAUSED],
      ['DISABLED', WHATSAPP_TEMPLATE_STATUS.DISABLED],
      ['PENDING', WHATSAPP_TEMPLATE_STATUS.PENDING_REVIEW],
      ['IN_APPEAL', WHATSAPP_TEMPLATE_STATUS.PENDING_REVIEW],
    ])('maps Meta "%s" to %s', async (metaStatus, expected) => {
      graph.listTemplates.mockResolvedValueOnce([
        remote({ status: metaStatus }),
      ]);
      templates.findOne.mockResolvedValue(null);

      await service.syncAccount(TENANT);

      expect(templates.save).toHaveBeenCalledWith(
        expect.objectContaining({ status: expected }),
      );
    });

    it('treats an UNKNOWN Meta status as pending — never as sendable', async () => {
      graph.listTemplates.mockResolvedValueOnce([
        remote({ status: 'SOME_NEW_META_STATUS' }),
      ]);
      templates.findOne.mockResolvedValue(null);

      await service.syncAccount(TENANT);

      // Defaulting an unknown status to APPROVED would push messages Meta rejects.
      expect(templates.save).toHaveBeenCalledWith(
        expect.objectContaining({
          status: WHATSAPP_TEMPLATE_STATUS.PENDING_REVIEW,
        }),
      );
    });

    it('overwrites a locally-approved template that Meta has since rejected', async () => {
      graph.listTemplates.mockResolvedValueOnce([
        remote({
          status: 'REJECTED',
          rejected_reason: undefined,
          rejectedReason: 'SCAM',
        }),
      ]);
      templates.findOne.mockResolvedValueOnce({
        id: 'local-1',
        status: WHATSAPP_TEMPLATE_STATUS.APPROVED,
      });

      await service.syncAccount(TENANT);

      // This is exactly the state that causes silent campaign failure.
      expect(templates.save).toHaveBeenCalledWith(
        expect.objectContaining({
          status: WHATSAPP_TEMPLATE_STATUS.REJECTED,
          rejected_reason: 'SCAM',
        }),
      );
    });
  });

  describe('components normalization', () => {
    it("wraps Meta's array into the jsonb object column", async () => {
      graph.listTemplates.mockResolvedValueOnce([
        remote({ components: [{ type: 'BODY', text: 'Hi {{1}}' }] }),
      ]);
      templates.findOne.mockResolvedValue(null);

      await service.syncAccount(TENANT);

      expect(templates.save).toHaveBeenCalledWith(
        expect.objectContaining({
          components: { components: [{ type: 'BODY', text: 'Hi {{1}}' }] },
        }),
      );
    });
  });

  describe('Meta refusal diagnosis (the production 100/33 case)', () => {
    const metaError = (metaCode: number, metaSubcode?: number) =>
      new AppError(ErrorCode.UNPROCESSABLE_ENTITY, {
        message:
          "Meta rejected the request: Unsupported get request. Object with ID 'waba-1' does not exist, cannot be loaded due to missing permissions, or does not support this operation.",
        publicContext: {
          meta: {
            kind: 'rejected',
            retriable: false,
            httpStatus: 400,
            metaCode,
            metaSubcode,
          },
        },
        internalContext: { httpStatus: 400, metaCode, metaSubcode },
      });
    const validToken = (over: Record<string, unknown> = {}) => ({
      appId: '',
      isValid: true,
      scopes: ['whatsapp_business_management', 'whatsapp_business_messaging'],
      granularScopes: [
        { scope: 'whatsapp_business_management', targetIds: ['waba-1'] },
      ],
      ...over,
    });

    const failWith = async () => {
      try {
        await service.syncAccount(TENANT, 'acc-1');
      } catch (err) {
        return err as AppError;
      }
      throw new Error('expected the sync to fail');
    };

    it('WABA no longer among the token’s granted assets → WABA_NOT_SHARED, Meta’s original kept', async () => {
      graph.listTemplates.mockRejectedValue(metaError(100, 33));
      graph.debugToken.mockResolvedValue(
        validToken({
          granularScopes: [
            {
              scope: 'whatsapp_business_management',
              targetIds: ['other-waba'],
            },
          ],
        }),
      );
      const err = await failWith();
      expect(err.code).toBe(ErrorCode.UNPROCESSABLE_ENTITY);
      expect(err.publicContext).toMatchObject({
        reason: 'WABA_NOT_SHARED',
        accountId: 'acc-1',
        meta: { metaCode: 100, metaSubcode: 33 },
      });
      expect(err.message).toMatch(/no longer shared/);
      // The account is NOT marked expired: its token still works for other assets.
      expect(accounts.update).not.toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ connection_status: 'EXPIRED' }),
      );
    });

    it('token missing the management permission → MISSING_PERMISSION', async () => {
      graph.listTemplates.mockRejectedValue(metaError(100, 33));
      graph.debugToken.mockResolvedValue(
        validToken({ scopes: ['whatsapp_business_messaging'] }),
      );
      expect((await failWith()).publicContext).toMatchObject({
        reason: 'MISSING_PERMISSION',
      });
    });

    it('token no longer valid → TOKEN_INVALID and the account is marked EXPIRED', async () => {
      graph.listTemplates.mockRejectedValue(metaError(100, 33));
      graph.debugToken.mockResolvedValue(validToken({ isValid: false }));
      expect((await failWith()).publicContext).toMatchObject({
        reason: 'TOKEN_INVALID',
      });
      expect(accounts.update).toHaveBeenCalledWith(
        expect.objectContaining({
          id: 'acc-1',
          connection_status: 'CONNECTED',
        }),
        { connection_status: 'EXPIRED' },
      );
    });

    it('Meta 190 (expired token) → TOKEN_INVALID without a debug_token call', async () => {
      graph.listTemplates.mockRejectedValue(metaError(190));
      expect((await failWith()).publicContext).toMatchObject({
        reason: 'TOKEN_INVALID',
      });
      expect(graph.debugToken).not.toHaveBeenCalled();
    });

    it('token fine and WABA granted, Meta still refuses → WABA_NOT_ACCESSIBLE', async () => {
      graph.listTemplates.mockRejectedValue(metaError(100, 33));
      graph.debugToken.mockResolvedValue(validToken());
      expect((await failWith()).publicContext).toMatchObject({
        reason: 'WABA_NOT_ACCESSIBLE',
      });
    });

    it('debug_token itself failing still yields an actionable reason, not a crash', async () => {
      graph.listTemplates.mockRejectedValue(metaError(100, 33));
      graph.debugToken.mockRejectedValue(new Error('network'));
      expect((await failWith()).publicContext).toMatchObject({
        reason: 'WABA_NOT_ACCESSIBLE',
      });
    });

    it('never puts the access token in the error', async () => {
      graph.listTemplates.mockRejectedValue(metaError(100, 33));
      graph.debugToken.mockResolvedValue(validToken({ isValid: false }));
      const err = await failWith();
      expect(
        JSON.stringify({
          m: err.message,
          p: err.publicContext,
          i: err.internalContext,
        }),
      ).not.toContain('token-1');
    });

    it('other Meta errors (rate limit, 5xx, timeouts) pass through unchanged', async () => {
      const rateLimited = metaError(4);
      graph.listTemplates.mockRejectedValue(rateLimited);
      expect(await failWith()).toBe(rateLimited);
      expect(graph.debugToken).not.toHaveBeenCalled();
    });

    it('nothing is written or pruned when the pull fails', async () => {
      graph.listTemplates.mockRejectedValue(metaError(100, 33));
      graph.debugToken.mockResolvedValue(validToken());
      await failWith();
      expect(templates.save).not.toHaveBeenCalled();
      expect(templates.softRemove).not.toHaveBeenCalled();
      expect(accounts.update).not.toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ last_synced_at: expect.anything() }),
      );
    });

    it('re-running a successful sync is idempotent (updates, never duplicates)', async () => {
      graph.listTemplates.mockResolvedValue([remote()]);
      templates.findOne.mockResolvedValueOnce(null).mockResolvedValueOnce(null);
      const first = await service.syncAccount(TENANT);
      expect(first).toMatchObject({ created: 1, updated: 0 });
      const saved = templates.save.mock.calls[0][0];
      templates.findOne.mockResolvedValueOnce({
        ...saved,
        id: 'row-1',
        last_synced_at: null,
      });
      const second = await service.syncAccount(TENANT);
      expect(second).toMatchObject({ created: 0, updated: 1 });
    });
  });

  describe('syncAfterOnboarding', () => {
    it('never lets a sync failure undo a valid connection', async () => {
      graph.listTemplates.mockRejectedValueOnce(new Error('Meta is down'));

      // The clinic IS connected; templates can be re-synced from the UI.
      await expect(
        service.syncAfterOnboarding(TENANT, 'acc-1'),
      ).resolves.toBeUndefined();
    });
  });

  // ─────────────────────── reconciliation hardening ───────────────────────

  describe('reconciliation hardening', () => {
    it('clears a stale rejection reason when Meta approves ("NONE" is not a reason)', async () => {
      graph.listTemplates.mockResolvedValueOnce([
        remote({ status: 'APPROVED', rejectedReason: 'NONE' }),
      ]);
      templates.findOne.mockResolvedValueOnce({
        id: 'local-1',
        rejected_reason: 'OLD',
      });

      await service.syncAccount(TENANT);

      expect(templates.save).toHaveBeenCalledWith(
        expect.objectContaining({ status: 'approved', rejected_reason: null }),
      );
    });

    it('keeps the parameter format so the send path can fill NAMED templates by name', async () => {
      graph.listTemplates.mockResolvedValueOnce([
        remote({
          components: [{ type: 'BODY', text: 'Hi {{name}}' }],
          parameterFormat: 'named',
        }),
      ]);
      templates.findOne.mockResolvedValue(null);

      await service.syncAccount(TENANT);

      expect(templates.save).toHaveBeenCalledWith(
        expect.objectContaining({
          components: {
            components: [{ type: 'BODY', text: 'Hi {{name}}' }],
            parameter_format: 'NAMED',
          },
        }),
      );
    });

    it('revives a soft-deleted row (looked up withDeleted) instead of hitting the unique key', async () => {
      graph.listTemplates.mockResolvedValueOnce([remote()]);
      templates.findOne.mockResolvedValueOnce({
        id: 'tomb',
        deleted_at: new Date(),
      });

      await service.syncAccount(TENANT);

      expect(templates.findOne.mock.calls[0][0]).toMatchObject({
        withDeleted: true,
      });
      expect(templates.save).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'tomb', deleted_at: null }),
      );
    });

    it('does not let one bad template abort the rest, and never prunes after a partial write', async () => {
      graph.listTemplates.mockResolvedValueOnce([
        remote({ id: 'a' }),
        remote({ id: 'b', name: 'other' }),
      ]);
      templates.findOne.mockResolvedValue(null);
      templates.save
        .mockRejectedValueOnce(new Error('bad row'))
        .mockImplementation(async (v: object) => v);

      const result = await service.syncAccount(TENANT);

      expect(result).toMatchObject({
        fetched: 2,
        created: 1,
        failed: 1,
        removed: 0,
      });
      expect(templates.find).not.toHaveBeenCalled(); // no prune query at all
    });

    it('removes mirror rows Meta no longer lists (scoped to this tenant + WABA)', async () => {
      graph.listTemplates.mockResolvedValueOnce([remote({ id: 'kept' })]);
      templates.findOne.mockResolvedValue(null);
      const old = new Date(Date.now() - 3_600_000);
      templates.find.mockResolvedValueOnce([
        {
          id: 'gone-1',
          provider_template_id: 'deleted-on-meta',
          last_synced_at: old,
        },
      ]);

      const result = await service.syncAccount(TENANT);

      expect(result.removed).toBe(1);
      expect(templates.softRemove).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'gone-1' }),
      );
      const where = templates.find.mock.calls[0][0].where;
      expect(where).toMatchObject({
        tenant: { id: TENANT },
        waba_id: 'waba-1',
      });
    });

    it('does not overwrite a row a webhook updated AFTER the pull began', async () => {
      graph.listTemplates.mockResolvedValueOnce([
        remote({ status: 'PENDING' }),
      ]);
      templates.findOne.mockResolvedValueOnce({
        id: 'local-1',
        status: 'approved',
        last_synced_at: new Date(Date.now() + 60_000),
      });

      const result = await service.syncAccount(TENANT);

      expect(templates.save).not.toHaveBeenCalled();
      expect(result).toMatchObject({ created: 0, updated: 0 });
    });
  });

  // ─────────────────────────── webhook application ───────────────────────────

  describe('applyWebhookEvent', () => {
    const T = 1_760_000_000; // seconds
    beforeEach(() => {
      // t1 holds a live number on waba-1 (the R3 isolation filter).
      accounts.find.mockResolvedValue([{ tenant: { id: 't1' } }]);
    });
    const row = (over: Record<string, unknown> = {}) => ({
      id: 'local-1',
      tenant: { id: 't1' },
      waba_id: 'waba-1',
      provider_template_id: 'meta-tpl-1',
      status: 'pending_review',
      last_synced_at: new Date((T - 600) * 1000),
      ...over,
    });
    const ev = (over: Record<string, unknown> = {}) => ({
      field: 'message_template_status_update' as const,
      wabaId: 'waba-1',
      templateId: 'meta-tpl-1',
      eventTime: T,
      event: 'APPROVED',
      ...over,
    });

    it('Pending to Approved: writes the verdict, moves the STATUS clock to the event time, last_synced_at only forward', async () => {
      templates.find.mockResolvedValueOnce([row()]);

      const out = await service.applyWebhookEvent(ev());

      expect(out).toEqual({ applied: true, rows: 1 });
      expect(qb.set).toHaveBeenCalledWith(
        expect.objectContaining({
          status: 'approved',
          rejected_reason: null,
          status_event_at: new Date(T * 1000),
          last_synced_at: expect.any(Function),
        }),
      );
      expect(qb.set.mock.calls[0][0].last_synced_at()).toContain('GREATEST');
      expect(qb.setParameter).toHaveBeenCalledWith('at', new Date(T * 1000));
    });

    it('Rejected: stores the reason, with Meta recommendation for INVALID_FORMAT', async () => {
      templates.find.mockResolvedValueOnce([row()]);

      await service.applyWebhookEvent(
        ev({
          event: 'REJECTED',
          reason: 'INVALID_FORMAT',
          rejectionRecommendation: 'Remove the trailing variable',
        }),
      );

      expect(qb.set).toHaveBeenCalledWith(
        expect.objectContaining({
          status: 'rejected',
          rejected_reason: 'INVALID_FORMAT: Remove the trailing variable',
        }),
      );
    });

    it.each([
      ['PAUSED', 'paused'],
      ['DISABLED', 'disabled'],
    ])('%s becomes %s (not sendable)', async (event, status) => {
      templates.find.mockResolvedValueOnce([row({ status: 'approved' })]);
      await service.applyWebhookEvent(ev({ event, reason: 'NONE' }));
      expect(qb.set).toHaveBeenCalledWith(
        expect.objectContaining({ status, rejected_reason: null }),
      );
    });

    it('ignores an event for a template this platform does not mirror', async () => {
      templates.find.mockResolvedValueOnce([]);
      await expect(service.applyWebhookEvent(ev())).resolves.toEqual({
        applied: false,
        reason: 'unknown-template',
      });
      expect(qb.execute).not.toHaveBeenCalled();
    });

    it('looks the row up by BOTH waba and template id (an event cannot reach another WABA)', async () => {
      templates.find.mockResolvedValueOnce([]);
      await service.applyWebhookEvent(ev({ wabaId: 'waba-OTHER' }));
      expect(templates.find.mock.calls[0][0].where).toMatchObject({
        waba_id: 'waba-OTHER',
        provider_template_id: 'meta-tpl-1',
      });
    });

    it('out-of-order: an OLDER event is rejected by the guarded UPDATE (nothing changes)', async () => {
      templates.find.mockResolvedValueOnce([
        row({ status: 'approved', last_synced_at: new Date(T * 1000) }),
      ]);
      qb.execute.mockResolvedValueOnce({ affected: 0 });

      const out = await service.applyWebhookEvent(
        ev({ event: 'PENDING', eventTime: T - 300 }),
      );

      expect(out).toEqual({ applied: false, reason: 'stale' });
      // The ordering guard is in the statement itself, not a read-then-write.
      expect(qb.andWhere).toHaveBeenCalledWith(
        expect.stringContaining('status_event_at'),
        expect.objectContaining({ bound: new Date((T - 300 + 1) * 1000) }),
      );
    });

    it('duplicate delivery is idempotent: the same verdict is simply written again', async () => {
      templates.find.mockResolvedValue([row()]);
      await service.applyWebhookEvent(ev());
      await service.applyWebhookEvent(ev());
      const strip = ({ last_synced_at: _l, ...rest }: any) => rest;
      const patches = qb.set.mock.calls.map((c: any[]) => strip(c[0]));
      expect(patches[0]).toEqual(patches[1]);
    });

    it.each([
      [
        'message_template_status_update',
        { event: 'APPROVED' },
        'status_event_at',
      ],
      [
        'template_category_update',
        { category: 'MARKETING' },
        'category_event_at',
      ],
      [
        'template_category_update',
        { impendingCategoryChange: true, correctCategory: 'MARKETING' },
        'category_event_at',
      ],
      [
        'message_template_components_update',
        { componentTexts: { body: 'b' } },
        'components_event_at',
      ],
      [
        'message_template_quality_update',
        { qualityScore: 'RED' },
        'quality_score_at',
      ],
    ])(
      '%s (%j) is ordered on ITS OWN clock only (%s) — never on another kind’s, nor on last_synced_at',
      async (field, extra, clock) => {
        templates.find.mockResolvedValueOnce([
          row({
            components: { components: [{ type: 'BODY', text: 'a' }] },
          }),
        ]);
        await service.applyWebhookEvent({
          field: field as never,
          wabaId: 'waba-1',
          templateId: 'meta-tpl-1',
          eventTime: T,
          ...extra,
        });
        const guard = String(qb.andWhere.mock.calls[0][0]);
        expect(guard).toContain(clock);
        for (const other of [
          'status_event_at',
          'category_event_at',
          'components_event_at',
          'quality_score_at',
          'last_synced_at',
        ].filter((c) => c !== clock))
          expect(guard).not.toContain(other);
        expect(qb.set.mock.calls[0][0][clock]).toEqual(new Date(T * 1000));
      },
    );

    it('a status event carrying a category writes that category under the CATEGORY clock (a newer recategorisation is not undone)', async () => {
      templates.find.mockResolvedValueOnce([row()]);
      await service.applyWebhookEvent(ev({ category: 'UTILITY' }));
      const statusPatch = qb.set.mock.calls[0][0];
      expect(statusPatch).not.toHaveProperty('category');
      expect(qb.set.mock.calls[1][0]).toMatchObject({
        category: 'UTILITY',
        category_event_at: new Date(T * 1000),
      });
      expect(String(qb.andWhere.mock.calls[1][0])).toContain(
        'category_event_at',
      );
    });

    it('DELETED is ordered on the status clock: a newer category event does not block an older deletion', async () => {
      templates.find.mockResolvedValueOnce([
        row({
          status_event_at: new Date((T - 600) * 1000),
          category_event_at: new Date((T + 600) * 1000),
          last_synced_at: new Date((T + 600) * 1000),
        }),
      ]);
      await expect(
        service.applyWebhookEvent(ev({ event: 'DELETED', reason: null })),
      ).resolves.toEqual({ applied: true, rows: 1 });
      expect(templates.softRemove).toHaveBeenCalled();
    });

    it('DELETED older than the last status write is stale', async () => {
      templates.find.mockResolvedValueOnce([
        row({ status_event_at: new Date((T + 60) * 1000) }),
      ]);
      await expect(
        service.applyWebhookEvent(ev({ event: 'DELETED', reason: null })),
      ).resolves.toEqual({ applied: false, reason: 'stale' });
      expect(templates.softRemove).not.toHaveBeenCalled();
    });

    it('FLAGGED is a quality warning on a still-approved template: review status untouched, Meta’s word kept', async () => {
      templates.find.mockResolvedValueOnce([row({ status: 'approved' })]);
      await service.applyWebhookEvent(
        ev({ event: 'FLAGGED', statusDetail: 'quality: low' }),
      );
      const patch = qb.set.mock.calls[0][0];
      expect(patch).toMatchObject({
        meta_status: 'FLAGGED',
        meta_status_detail: 'quality: low',
      });
      expect(patch).not.toHaveProperty('status');
    });

    it('a status event keeps Meta’s raw word and its explanation next to the mapped status', async () => {
      templates.find.mockResolvedValueOnce([row({ status: 'approved' })]);
      await service.applyWebhookEvent(
        ev({
          event: 'LIMIT_EXCEEDED',
          reason: 'NONE',
          statusDetail: 'FIRST_PAUSE: paused for 3 hours',
        }),
      );
      expect(qb.set).toHaveBeenCalledWith(
        expect.objectContaining({
          status: 'paused',
          meta_status: 'LIMIT_EXCEEDED',
          meta_status_detail: 'FIRST_PAUSE: paused for 3 hours',
          rejected_reason: null,
        }),
      );
    });

    it('an unknown event name is treated as pending, never as approved', async () => {
      templates.find.mockResolvedValueOnce([row()]);
      await service.applyWebhookEvent(ev({ event: 'SOMETHING_NEW' }));
      expect(qb.set).toHaveBeenCalledWith(
        expect.objectContaining({ status: 'pending_review' }),
      );
    });

    it('DELETED removes the mirror row', async () => {
      templates.find.mockResolvedValueOnce([row()]);
      const out = await service.applyWebhookEvent(
        ev({ event: 'DELETED', reason: null }),
      );
      expect(out).toEqual({ applied: true, rows: 1 });
      expect(templates.softRemove).toHaveBeenCalled();
    });

    it('a COMPLETED category change updates the category (marketing consent depends on it)', async () => {
      templates.find.mockResolvedValueOnce([row({ status: 'approved' })]);
      await service.applyWebhookEvent({
        field: 'template_category_update',
        wabaId: 'waba-1',
        templateId: 'meta-tpl-1',
        eventTime: T,
        category: 'MARKETING',
      });
      expect(qb.set).toHaveBeenCalledWith(
        expect.objectContaining({ category: 'MARKETING' }),
      );
    });

    it('an IMPENDING category change is informational only', async () => {
      templates.find.mockResolvedValueOnce([row()]);
      await expect(
        service.applyWebhookEvent({
          field: 'template_category_update',
          wabaId: 'waba-1',
          templateId: 'meta-tpl-1',
          eventTime: T,
          category: 'UTILITY',
          impendingCategoryChange: true,
        }),
      ).resolves.toEqual({ applied: false, reason: 'ignored' });
      expect(qb.execute).not.toHaveBeenCalled();
    });

    it('an IMPENDING change with its target is shown as pending — the category itself is NOT changed yet', async () => {
      templates.find.mockResolvedValueOnce([row()]);
      await service.applyWebhookEvent({
        field: 'template_category_update',
        wabaId: 'waba-1',
        templateId: 'meta-tpl-1',
        eventTime: T,
        category: 'UTILITY',
        impendingCategoryChange: true,
        correctCategory: 'MARKETING',
        categoryUpdateAt: T + 86_400,
      });
      const patch = qb.set.mock.calls[0][0];
      expect(patch).toEqual({
        pending_category: 'MARKETING',
        pending_category_at: new Date((T + 86_400) * 1000),
        category_event_at: new Date(T * 1000),
        last_synced_at: expect.any(Function),
      });
      expect(patch).not.toHaveProperty('category');
    });

    it('the APPLIED change records the previous category and clears the announcement', async () => {
      templates.find.mockResolvedValueOnce([row({ status: 'approved' })]);
      await service.applyWebhookEvent({
        field: 'template_category_update',
        wabaId: 'waba-1',
        templateId: 'meta-tpl-1',
        eventTime: T,
        category: 'MARKETING',
        previousCategory: 'UTILITY',
      });
      expect(qb.set).toHaveBeenCalledWith(
        expect.objectContaining({
          category: 'MARKETING',
          previous_category: 'UTILITY',
          pending_category: null,
          pending_category_at: null,
        }),
      );
    });

    it('a quality update is ordered on its own clock and never touches the review status', async () => {
      templates.find.mockResolvedValueOnce([row({ status: 'approved' })]);
      await expect(
        service.applyWebhookEvent({
          field: 'message_template_quality_update',
          wabaId: 'waba-1',
          templateId: 'meta-tpl-1',
          eventTime: T,
          qualityScore: 'RED',
        }),
      ).resolves.toEqual({ applied: true, rows: 1 });
      expect(qb.set).toHaveBeenCalledWith({
        quality_score: 'RED',
        quality_score_at: new Date(T * 1000),
      });
      expect(
        qb.andWhere.mock.calls.some((c: unknown[]) =>
          String(c[0]).includes('quality_score_at'),
        ),
      ).toBe(true);
    });

    it('a components update rewrites the stored body/footer texts in place, keeping buttons', async () => {
      templates.find.mockResolvedValueOnce([
        row({
          status: 'approved',
          components: {
            parameter_format: 'POSITIONAL',
            components: [
              { type: 'BODY', text: 'old {{1}}' },
              { type: 'FOOTER', text: 'old footer' },
              { type: 'BUTTONS', buttons: [{ type: 'URL', text: 'Go' }] },
            ],
          },
        }),
      ]);
      await service.applyWebhookEvent({
        field: 'message_template_components_update',
        wabaId: 'waba-1',
        templateId: 'meta-tpl-1',
        eventTime: T,
        componentTexts: { body: 'new {{1}}', footer: 'new footer' },
      });
      const patch = qb.set.mock.calls[0][0];
      expect(patch.components).toEqual({
        parameter_format: 'POSITIONAL',
        components: [
          { type: 'BODY', text: 'new {{1}}' },
          { type: 'FOOTER', text: 'new footer' },
          { type: 'BUTTONS', buttons: [{ type: 'URL', text: 'Go' }] },
        ],
      });
      expect(patch.components_event_at).toEqual(new Date(T * 1000));
      expect(patch.last_synced_at).toEqual(expect.any(Function));
    });
  });

  describe('applyWebhookEvent — tenant isolation (audit R3)', () => {
    it('never updates the copy of a clinic that no longer holds the WABA', async () => {
      templates.find.mockResolvedValueOnce([
        { id: 'mine', tenant: { id: 't1' }, waba_id: 'waba-1' },
        { id: 'former-holder', tenant: { id: 't-gone' }, waba_id: 'waba-1' },
      ]);
      accounts.find.mockResolvedValueOnce([{ tenant: { id: 't1' } }]);
      const qbx = createMockQueryBuilder();
      qbx.execute.mockResolvedValue({ affected: 1 });
      templates.createQueryBuilder.mockReturnValue(qbx);

      await service.applyWebhookEvent({
        field: 'message_template_status_update',
        wabaId: 'waba-1',
        templateId: 'meta-tpl-1',
        eventTime: 1_760_000_000,
        event: 'APPROVED',
      });

      const idsCall = qbx.where.mock.calls.find((c: unknown[]) =>
        String(c[0]).includes('id IN'),
      );
      expect(idsCall?.[1]).toEqual({ ids: ['mine'] });
      expect(accounts.find.mock.calls[0][0].where).toMatchObject({
        waba_id: 'waba-1',
      });
    });

    it('is a no-op when no clinic holds the WABA any more', async () => {
      templates.find.mockResolvedValueOnce([
        { id: 'x', tenant: { id: 't-gone' } },
      ]);
      accounts.find.mockResolvedValueOnce([]);
      await expect(
        service.applyWebhookEvent({
          field: 'message_template_status_update',
          wabaId: 'waba-1',
          templateId: 'meta-tpl-1',
          eventTime: 1_760_000_000,
          event: 'APPROVED',
        }),
      ).resolves.toEqual({ applied: false, reason: 'unknown-template' });
    });
  });

  describe('tenantsForTemplate', () => {
    it('attributes an event only to tenants that hold the WABA now', async () => {
      templates.find.mockResolvedValueOnce([
        { tenant: { id: 't1' } },
        { tenant: { id: 't-gone' } },
      ]);
      accounts.find.mockResolvedValueOnce([{ tenant: { id: 't1' } }]);
      await expect(
        service.tenantsForTemplate('waba-1', 'meta-tpl-1'),
      ).resolves.toEqual(['t1']);
    });

    it('attributes an event only to tenants that own that exact (waba, template) row', async () => {
      accounts.find.mockResolvedValueOnce([{ tenant: { id: 't1' } }]);
      templates.find.mockResolvedValueOnce([
        { tenant: { id: 't1' } },
        { tenant: { id: 't1' } },
      ]);
      await expect(
        service.tenantsForTemplate('waba-1', 'meta-tpl-1'),
      ).resolves.toEqual(['t1']);
      expect(templates.find.mock.calls[0][0].where).toMatchObject({
        waba_id: 'waba-1',
        provider_template_id: 'meta-tpl-1',
      });
    });
  });
});
