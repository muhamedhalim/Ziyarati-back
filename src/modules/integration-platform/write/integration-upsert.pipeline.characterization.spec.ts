import { IsString } from 'class-validator';

import { IntegrationUpsertService } from './integration-upsert.service';
import { viewFingerprint } from './source-of-truth';
import {
  CONFLICT_POLICY,
  CONFLICT_REASON,
  INTEGRATION_RESOURCE,
  MAPPING_SOURCE,
  UPSERT_LIFECYCLE,
  UPSERT_OUTCOME,
} from '../integration-platform.constants';
import { AppError, ErrorCode } from '../../../common/errors';

/**
 * CQ-05 / CQ-10 characterization of `IntegrationUpsertService.upsertOne` -> `run`
 * (the 398-line decision pipeline). A fake adapter replaces the real `service`
 * adapter so every branch is reachable and every side effect observable:
 *
 *   mapped      -> lifecycle-create redelivery | conflict report | skip | apply
 *   unmapped    -> cancel/reschedule refusal
 *   natural key -> link (dry-run and real), apply, report, baseline
 *   nothing     -> creation forbidden | create (dry-run and real)
 *
 * Written BEFORE `run` was split into per-branch steps and must pass unchanged.
 */

const TENANT = 't-1';
const CONN = 'c-1';
const ACTOR = { userId: '11111111-1111-4111-8111-111111111111' };
const SERVICE = INTEGRATION_RESOURCE.SERVICE;
const EXT = 'EXT-1';

class NameDto {
  @IsString()
  name!: string;
}

const current = { name: 'Old' };
const mapping = (over: Record<string, unknown> = {}) => ({
  id: 'map-1',
  internal_resource_id: 'int-1',
  last_synced_hash: null,
  ...over,
});

function build(
  opts: {
    mapping?: Record<string, unknown> | null;
    current?: Record<string, unknown> | null;
    natural?: { id: string } | null;
    adapter?: Record<string, unknown>;
    noAdapter?: boolean;
  } = {},
) {
  const adapter = {
    createDto: NameDto,
    updateDto: NameDto,
    currentView: jest
      .fn()
      .mockResolvedValue(
        opts.current === undefined ? { ...current } : opts.current,
      ),
    naturalMatch: jest.fn().mockResolvedValue(opts.natural ?? null),
    create: jest.fn().mockResolvedValue({ id: 'int-new' }),
    update: jest
      .fn()
      .mockImplementation(async (_t: string, id: string) => ({ id })),
    ...opts.adapter,
  };
  const idMap = {
    findByExternalId: jest.fn().mockResolvedValue(opts.mapping ?? null),
    link: jest.fn().mockResolvedValue({ id: 'map-linked' }),
    recordBaseline: jest.fn().mockResolvedValue(undefined),
  };
  const conflicts = { record: jest.fn().mockResolvedValue(null) };
  const audit = { record: jest.fn().mockResolvedValue(undefined) };
  const none = {} as never;
  const service = new IntegrationUpsertService(
    none,
    none,
    none,
    none,
    none,
    none,
    none,
    none,
    idMap as never,
    none,
    audit as never,
    conflicts as never,
  );
  (service as unknown as { adapters: Record<string, unknown> }).adapters[
    SERVICE
  ] = opts.noAdapter ? undefined : adapter;
  const run = (
    data: Record<string, unknown>,
    policy: string,
    o: {
      dryRun?: boolean;
      lifecycle?: (typeof UPSERT_LIFECYCLE)[keyof typeof UPSERT_LIFECYCLE];
      safe?: boolean;
    } = {},
  ) => service.upsertOne(TENANT, SERVICE, CONN, policy, EXT, data, ACTOR, o);
  return { run, adapter, idMap, conflicts, audit };
}

const NEW = { name: 'New' };

describe('IntegrationUpsertService.upsertOne — pipeline characterization', () => {
  describe('guards', () => {
    it('refuses a resource with no write adapter (422); safe mode turns it into FAILED', async () => {
      const h = build({ noAdapter: true });
      await expect(
        h.run(NEW, CONFLICT_POLICY.EXTERNAL_WINS),
      ).rejects.toMatchObject({
        code: ErrorCode.UNPROCESSABLE_ENTITY,
      });
      await expect(
        h.run(NEW, CONFLICT_POLICY.EXTERNAL_WINS, { safe: true }),
      ).resolves.toEqual({
        outcome: UPSERT_OUTCOME.FAILED,
        externalId: EXT,
        internalId: null,
        error: expect.stringContaining('not yet supported'),
      });
    });

    it('safe mode hides a non-AppError behind a fixed message', async () => {
      const h = build({
        adapter: {
          currentView: jest
            .fn()
            .mockRejectedValue(new Error('db down: secret')),
        },
        mapping: mapping(),
      });
      await expect(
        h.run(NEW, CONFLICT_POLICY.EXTERNAL_WINS, { safe: true }),
      ).resolves.toEqual({
        outcome: UPSERT_OUTCOME.FAILED,
        externalId: EXT,
        internalId: null,
        error: 'Record failed to import',
      });
      await expect(h.run(NEW, CONFLICT_POLICY.EXTERNAL_WINS)).rejects.toThrow(
        'db down: secret',
      );
    });

    it('a protected field is refused before anything is read', async () => {
      const h = build({ mapping: mapping() });
      await expect(
        h.run({ name: 'x', tenantId: 'other' }, CONFLICT_POLICY.EXTERNAL_WINS),
      ).rejects.toBeInstanceOf(AppError);
      expect(h.idMap.findByExternalId).not.toHaveBeenCalled();
    });

    it('normalize runs first, receives the context, and its output is what is diffed', async () => {
      const normalize = jest.fn().mockResolvedValue({ name: 'Old' });
      const h = build({ mapping: mapping(), adapter: { normalize } });
      const r = await h.run({ name: 'Raw' }, CONFLICT_POLICY.EXTERNAL_WINS);
      expect(normalize).toHaveBeenCalledWith(
        TENANT,
        { name: 'Raw' },
        expect.objectContaining({
          actor: ACTOR,
          raw: { name: 'Raw' },
          connectionId: CONN,
        }),
      );
      expect(r.outcome).toBe(UPSERT_OUTCOME.SKIPPED);
    });
  });

  describe('known mapping', () => {
    it('refuses when the mapped internal record no longer exists', async () => {
      const h = build({ mapping: mapping(), current: null });
      await expect(
        h.run(NEW, CONFLICT_POLICY.EXTERNAL_WINS),
      ).rejects.toMatchObject({ code: ErrorCode.UNPROCESSABLE_ENTITY });
    });

    it('lifecycle CREATE redelivery, identical -> SKIPPED, nothing written', async () => {
      const h = build({ mapping: mapping() });
      const r = await h.run({ name: 'Old' }, CONFLICT_POLICY.EXTERNAL_WINS, {
        lifecycle: UPSERT_LIFECYCLE.CREATE,
      });
      expect(r).toEqual({
        outcome: UPSERT_OUTCOME.SKIPPED,
        externalId: EXT,
        internalId: 'int-1',
      });
      expect(h.adapter.update).not.toHaveBeenCalled();
      expect(h.conflicts.record).not.toHaveBeenCalled();
    });

    it('lifecycle CREATE redelivery, different -> conflict LIFECYCLE_NOT_ALLOWED, never an update', async () => {
      const h = build({ mapping: mapping() });
      const r = await h.run(NEW, CONFLICT_POLICY.EXTERNAL_WINS, {
        lifecycle: UPSERT_LIFECYCLE.CREATE,
      });
      expect(r).toEqual({
        outcome: UPSERT_OUTCOME.CONFLICTED,
        externalId: EXT,
        internalId: 'int-1',
        changedFields: ['name'],
        reason: CONFLICT_REASON.LIFECYCLE_NOT_ALLOWED,
      });
      expect(h.conflicts.record).toHaveBeenCalledWith({
        tenantId: TENANT,
        connectionId: CONN,
        resource: SERVICE,
        externalId: EXT,
        internalId: 'int-1',
        changedFields: ['name'],
        policy: CONFLICT_POLICY.EXTERNAL_WINS,
        externalValues: NEW,
        platformValues: current,
        reason: CONFLICT_REASON.LIFECYCLE_NOT_ALLOWED,
      });
      expect(h.adapter.update).not.toHaveBeenCalled();
    });

    it('lifecycle CREATE redelivery in dry-run reports the conflict but records nothing', async () => {
      const h = build({ mapping: mapping() });
      const r = await h.run(NEW, CONFLICT_POLICY.EXTERNAL_WINS, {
        lifecycle: UPSERT_LIFECYCLE.CREATE,
        dryRun: true,
      });
      expect(r.outcome).toBe(UPSERT_OUTCOME.CONFLICTED);
      expect(h.conflicts.record).not.toHaveBeenCalled();
    });

    it('external_wins applies, refreshes the baseline and audits UPSERT/UPDATED', async () => {
      const h = build({ mapping: mapping() });
      const r = await h.run(NEW, CONFLICT_POLICY.EXTERNAL_WINS);
      expect(r).toEqual({
        outcome: UPSERT_OUTCOME.UPDATED,
        externalId: EXT,
        internalId: 'int-1',
        changedFields: ['name'],
      });
      expect(h.adapter.update).toHaveBeenCalledWith(TENANT, 'int-1', NEW, {
        actor: ACTOR,
        raw: NEW,
        connectionId: CONN,
        lifecycle: undefined,
        changedFields: ['name'],
      });
      expect(h.idMap.recordBaseline).toHaveBeenCalledWith(
        'map-1',
        viewFingerprint(current),
      );
      expect(h.audit.record).toHaveBeenCalledWith(
        expect.anything(),
        TENANT,
        SERVICE,
        'int-1',
        ACTOR,
        {
          connectionId: CONN,
          externalId: EXT,
          outcome: UPSERT_OUTCOME.UPDATED,
          changedFields: ['name'],
        },
      );
    });

    it('reject_and_report with a clinic edit present -> conflict recorded, no write', async () => {
      const h = build({ mapping: mapping({ last_synced_hash: 'stale' }) });
      const r = await h.run(NEW, CONFLICT_POLICY.REJECT_AND_REPORT);
      expect(r).toMatchObject({
        outcome: UPSERT_OUTCOME.CONFLICTED,
        internalId: 'int-1',
        changedFields: ['name'],
        reason: CONFLICT_REASON.FIELD_DIVERGENCE,
      });
      expect(h.conflicts.record).toHaveBeenCalledTimes(1);
      expect(h.adapter.update).not.toHaveBeenCalled();
    });

    it('reject_and_report with the platform untouched since the baseline -> applies and rebaselines', async () => {
      const h = build({
        mapping: mapping({ last_synced_hash: viewFingerprint(current) }),
      });
      const r = await h.run(NEW, CONFLICT_POLICY.REJECT_AND_REPORT);
      expect(r.outcome).toBe(UPSERT_OUTCOME.UPDATED);
      expect(h.idMap.recordBaseline).toHaveBeenCalledWith(
        'map-1',
        viewFingerprint(current),
      );
      expect(h.conflicts.record).not.toHaveBeenCalled();
    });

    it('platform_wins with a different value -> SKIPPED, no write, no baseline', async () => {
      const h = build({ mapping: mapping() });
      const r = await h.run(NEW, CONFLICT_POLICY.PLATFORM_WINS);
      expect(r).toEqual({
        outcome: UPSERT_OUTCOME.SKIPPED,
        externalId: EXT,
        internalId: 'int-1',
      });
      expect(h.adapter.update).not.toHaveBeenCalled();
      expect(h.idMap.recordBaseline).not.toHaveBeenCalled();
    });

    it('identical payload on a mapping with no baseline -> SKIPPED and the baseline is recorded (not in dry-run)', async () => {
      const h = build({ mapping: mapping() });
      expect(
        (await h.run({ name: 'Old' }, CONFLICT_POLICY.EXTERNAL_WINS)).outcome,
      ).toBe(UPSERT_OUTCOME.SKIPPED);
      expect(h.idMap.recordBaseline).toHaveBeenCalledWith(
        'map-1',
        viewFingerprint(current),
      );
      const d = build({ mapping: mapping() });
      await d.run({ name: 'Old' }, CONFLICT_POLICY.EXTERNAL_WINS, {
        dryRun: true,
      });
      expect(d.idMap.recordBaseline).not.toHaveBeenCalled();
    });

    it('identical payload on an already-baselined mapping -> SKIPPED, nothing recorded', async () => {
      const h = build({
        mapping: mapping({ last_synced_hash: viewFingerprint(current) }),
      });
      await h.run({ name: 'Old' }, CONFLICT_POLICY.EXTERNAL_WINS);
      expect(h.idMap.recordBaseline).not.toHaveBeenCalled();
    });

    it('an explicit lifecycle (cancel) is an instruction: it updates even with an empty diff', async () => {
      const h = build({ mapping: mapping() });
      const r = await h.run({ name: 'Old' }, CONFLICT_POLICY.PLATFORM_WINS, {
        lifecycle: UPSERT_LIFECYCLE.CANCEL,
      });
      expect(r).toEqual({
        outcome: UPSERT_OUTCOME.UPDATED,
        externalId: EXT,
        internalId: 'int-1',
        changedFields: [],
      });
      expect(h.adapter.update).toHaveBeenCalledWith(
        TENANT,
        'int-1',
        { name: 'Old' },
        expect.objectContaining({ lifecycle: UPSERT_LIFECYCLE.CANCEL }),
      );
    });

    it('a payload-level lifecycle hint counts when the adapter says so', async () => {
      const h = build({
        mapping: mapping(),
        adapter: { hasLifecycleIntent: jest.fn().mockReturnValue(true) },
      });
      const r = await h.run({ name: 'Old' }, CONFLICT_POLICY.PLATFORM_WINS);
      expect(r.outcome).toBe(UPSERT_OUTCOME.UPDATED);
    });

    it('dry-run apply -> UPDATED with the diff and no write', async () => {
      const h = build({ mapping: mapping() });
      const r = await h.run(NEW, CONFLICT_POLICY.EXTERNAL_WINS, {
        dryRun: true,
      });
      expect(r).toEqual({
        outcome: UPSERT_OUTCOME.UPDATED,
        externalId: EXT,
        internalId: 'int-1',
        changedFields: ['name'],
      });
      expect(h.adapter.update).not.toHaveBeenCalled();
      expect(h.audit.record).not.toHaveBeenCalled();
    });

    it('validates the update against the domain DTO before writing (422 fields), unless the adapter validates itself', async () => {
      const h = build({ mapping: mapping() });
      await expect(
        h.run({ name: 123 }, CONFLICT_POLICY.EXTERNAL_WINS),
      ).rejects.toMatchObject({
        code: ErrorCode.VALIDATION_ERROR,
        publicContext: { fields: ['name'] },
      });
      expect(h.adapter.update).not.toHaveBeenCalled();
      const own = build({
        mapping: mapping(),
        adapter: { validatesInAdapter: true },
      });
      await own.run({ name: 123 }, CONFLICT_POLICY.EXTERNAL_WINS);
      expect(own.adapter.update).toHaveBeenCalled();
    });
  });

  describe('no mapping', () => {
    it.each([UPSERT_LIFECYCLE.CANCEL, UPSERT_LIFECYCLE.RESCHEDULE])(
      'unmapped %s is never an implicit create',
      async (lifecycle) => {
        const h = build();
        const r = await h.run(NEW, CONFLICT_POLICY.EXTERNAL_WINS, {
          lifecycle,
        });
        expect(r).toEqual({
          outcome: UPSERT_OUTCOME.CONFLICTED,
          externalId: EXT,
          internalId: null,
          changedFields: ['name'],
          reason: CONFLICT_REASON.LIFECYCLE_NOT_ALLOWED,
          error: `No service is mapped to this external id; ${lifecycle} cannot create one`,
        });
        expect(h.conflicts.record).toHaveBeenCalledWith(
          expect.objectContaining({
            internalId: null,
            platformValues: {},
            reason: CONFLICT_REASON.LIFECYCLE_NOT_ALLOWED,
          }),
        );
        expect(h.adapter.create).not.toHaveBeenCalled();
        expect(h.adapter.naturalMatch).not.toHaveBeenCalled();
      },
    );

    it('unmapped cancel in dry-run records nothing', async () => {
      const h = build();
      await h.run(NEW, CONFLICT_POLICY.EXTERNAL_WINS, {
        lifecycle: UPSERT_LIFECYCLE.CANCEL,
        dryRun: true,
      });
      expect(h.conflicts.record).not.toHaveBeenCalled();
    });

    describe('natural-key match', () => {
      const natural = { id: 'int-9' };
      it('dry-run: report | apply | linked', async () => {
        const rep = build({ natural, current: { name: 'Old' } });
        expect(
          await rep.run(NEW, CONFLICT_POLICY.REJECT_AND_REPORT, {
            dryRun: true,
          }),
        ).toMatchObject({
          outcome: UPSERT_OUTCOME.CONFLICTED,
          internalId: 'int-9',
        });
        const app = build({ natural });
        expect(
          await app.run(NEW, CONFLICT_POLICY.EXTERNAL_WINS, { dryRun: true }),
        ).toEqual({
          outcome: UPSERT_OUTCOME.UPDATED,
          externalId: EXT,
          internalId: 'int-9',
          changedFields: ['name'],
        });
        const lnk = build({ natural });
        expect(
          await lnk.run(NEW, CONFLICT_POLICY.PLATFORM_WINS, { dryRun: true }),
        ).toEqual({
          outcome: UPSERT_OUTCOME.LINKED,
          externalId: EXT,
          internalId: 'int-9',
        });
        for (const h of [rep, app, lnk]) {
          expect(h.idMap.link).not.toHaveBeenCalled();
          expect(h.adapter.update).not.toHaveBeenCalled();
        }
      });

      it('real, external_wins: links (PLATFORM source), audits the link, updates, rebaselines', async () => {
        const h = build({ natural });
        const r = await h.run(NEW, CONFLICT_POLICY.EXTERNAL_WINS);
        expect(r).toEqual({
          outcome: UPSERT_OUTCOME.UPDATED,
          externalId: EXT,
          internalId: 'int-9',
          changedFields: ['name'],
        });
        expect(h.idMap.link).toHaveBeenCalledWith(
          TENANT,
          CONN,
          SERVICE,
          EXT,
          'int-9',
          MAPPING_SOURCE.PLATFORM,
        );
        expect(h.audit.record).toHaveBeenCalledWith(
          expect.anything(),
          TENANT,
          SERVICE,
          'int-9',
          ACTOR,
          { connectionId: CONN, externalId: EXT },
        );
        expect(h.adapter.update).toHaveBeenCalledWith(
          TENANT,
          'int-9',
          NEW,
          expect.objectContaining({ changedFields: ['name'] }),
        );
        expect(h.idMap.recordBaseline).toHaveBeenCalledWith(
          'map-linked',
          viewFingerprint(current),
        );
      });

      it('real, reject_and_report: links, then records the conflict (no update)', async () => {
        const h = build({ natural });
        const r = await h.run(NEW, CONFLICT_POLICY.REJECT_AND_REPORT);
        expect(r).toMatchObject({
          outcome: UPSERT_OUTCOME.CONFLICTED,
          internalId: 'int-9',
          changedFields: ['name'],
        });
        expect(h.idMap.link).toHaveBeenCalledTimes(1);
        expect(h.conflicts.record).toHaveBeenCalledWith(
          expect.objectContaining({
            internalId: 'int-9',
            changedFields: ['name'],
            platformValues: current,
          }),
        );
        expect(h.adapter.update).not.toHaveBeenCalled();
      });

      it('real, identical: LINKED and the baseline is recorded', async () => {
        const h = build({ natural });
        const r = await h.run({ name: 'Old' }, CONFLICT_POLICY.EXTERNAL_WINS);
        expect(r).toEqual({
          outcome: UPSERT_OUTCOME.LINKED,
          externalId: EXT,
          internalId: 'int-9',
        });
        expect(h.idMap.recordBaseline).toHaveBeenCalledWith(
          'map-linked',
          viewFingerprint(current),
        );
      });

      it('real, platform_wins with a difference: LINKED but no baseline', async () => {
        const h = build({ natural });
        const r = await h.run(NEW, CONFLICT_POLICY.PLATFORM_WINS);
        expect(r.outcome).toBe(UPSERT_OUTCOME.LINKED);
        expect(h.idMap.recordBaseline).not.toHaveBeenCalled();
      });

      it('validates before linking when it is going to apply', async () => {
        const h = build({ natural });
        await expect(
          h.run({ name: 5 }, CONFLICT_POLICY.EXTERNAL_WINS),
        ).rejects.toMatchObject({ code: ErrorCode.VALIDATION_ERROR });
        expect(h.idMap.link).not.toHaveBeenCalled();
      });
    });

    describe('create', () => {
      it('creation forbidden -> CONFLICTED with the adapter reason, review hook fired (not in dry-run)', async () => {
        const onCreateBlocked = jest.fn().mockResolvedValue(undefined);
        const h = build({ adapter: { canCreate: false, onCreateBlocked } });
        const r = await h.run(NEW, CONFLICT_POLICY.EXTERNAL_WINS);
        expect(r).toEqual({
          outcome: UPSERT_OUTCOME.CONFLICTED,
          externalId: EXT,
          internalId: null,
          changedFields: ['name'],
          reason: CONFLICT_REASON.MISSING_DEPENDENCY,
          error:
            'No matching internal record; creating this resource from an integration is not permitted',
        });
        expect(h.conflicts.record).toHaveBeenCalledWith(
          expect.objectContaining({
            internalId: null,
            platformValues: {},
            reason: CONFLICT_REASON.MISSING_DEPENDENCY,
          }),
        );
        expect(onCreateBlocked).toHaveBeenCalledWith(
          TENANT,
          NEW,
          { actor: ACTOR, raw: NEW, connectionId: CONN },
          EXT,
        );
        const d = build({
          adapter: { canCreate: false, onCreateBlocked: jest.fn() },
        });
        await d.run(NEW, CONFLICT_POLICY.EXTERNAL_WINS, { dryRun: true });
        expect(d.conflicts.record).not.toHaveBeenCalled();
      });

      it('creates, links as EXTERNAL, rebaselines and audits UPSERT/CREATED', async () => {
        const h = build();
        const r = await h.run(NEW, CONFLICT_POLICY.EXTERNAL_WINS);
        expect(r).toEqual({
          outcome: UPSERT_OUTCOME.CREATED,
          externalId: EXT,
          internalId: 'int-new',
        });
        expect(h.adapter.create).toHaveBeenCalledWith(TENANT, NEW, {
          actor: ACTOR,
          raw: NEW,
          connectionId: CONN,
          lifecycle: undefined,
        });
        expect(h.idMap.link).toHaveBeenCalledWith(
          TENANT,
          CONN,
          SERVICE,
          EXT,
          'int-new',
          MAPPING_SOURCE.EXTERNAL,
        );
        expect(h.idMap.recordBaseline).toHaveBeenCalledWith(
          'map-linked',
          viewFingerprint(current),
        );
        expect(h.audit.record).toHaveBeenCalledWith(
          expect.anything(),
          TENANT,
          SERVICE,
          'int-new',
          ACTOR,
          {
            connectionId: CONN,
            externalId: EXT,
            outcome: UPSERT_OUTCOME.CREATED,
          },
        );
      });

      it('dry-run create -> CREATED with a null id and no write', async () => {
        const h = build();
        expect(
          await h.run(NEW, CONFLICT_POLICY.EXTERNAL_WINS, { dryRun: true }),
        ).toEqual({
          outcome: UPSERT_OUTCOME.CREATED,
          externalId: EXT,
          internalId: null,
        });
        expect(h.adapter.create).not.toHaveBeenCalled();
      });

      it('validates against the create DTO first', async () => {
        const h = build();
        await expect(
          h.run({ name: 7 }, CONFLICT_POLICY.EXTERNAL_WINS),
        ).rejects.toMatchObject({ code: ErrorCode.VALIDATION_ERROR });
        expect(h.adapter.create).not.toHaveBeenCalled();
      });

      it('a baseline-refresh failure never fails the import', async () => {
        const h = build({
          adapter: { currentView: jest.fn().mockRejectedValue(new Error('x')) },
        });
        const r = await h.run(NEW, CONFLICT_POLICY.EXTERNAL_WINS);
        expect(r.outcome).toBe(UPSERT_OUTCOME.CREATED);
      });
    });
  });
});
