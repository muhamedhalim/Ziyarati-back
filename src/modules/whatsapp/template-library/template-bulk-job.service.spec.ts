import { FindOperator } from 'typeorm';

import { AppError, ErrorCode } from '../../../common/errors';
import { WhatsappTemplateBulkJob } from '../../../entities/WhatsApp/WhatsappTemplateBulkJob';
import { WhatsappTemplateBulkJobItem } from '../../../entities/WhatsApp/WhatsappTemplateBulkJobItem';
import { WHATSAPP_TEMPLATE_STATUS } from '../whatsapp.constants';
import { WhatsappTemplateBulkJobService } from './template-bulk-job.service';

const TENANT = 't1';
const OTHER = 't2';
const ACC = { id: 'acc-a', waba_id: 'waba-A' };
const KEYS = [
  'appointment_confirmation',
  'appointment_reminder_24h',
  'appointment_confirmation_en',
];

type Row = Record<string, any>;

/** Minimal in-memory TypeORM repository: enough of find/update/save for the service. */
function memoryRepo(rows: Row[], onSave?: (row: Row) => void) {
  let seq = 0;
  const matches = (row: Row, where: Row = {}): boolean =>
    Object.entries(where).every(([k, want]) => {
      const have = row[k];
      if (want instanceof FindOperator) {
        const v = want.value as any;
        if (want.type === 'in') return (v as unknown[]).includes(have);
        if (want.type === 'moreThan')
          return (
            have != null && new Date(have).getTime() > new Date(v).getTime()
          );
        throw new Error(`unsupported operator ${want.type}`);
      }
      if (want && typeof want === 'object' && !(want instanceof Date))
        return have != null && matches(have, want);
      return have === want;
    });
  const sort = (list: Row[], order?: Row) => {
    if (!order) return list;
    const [[k, dir]] = Object.entries(order);
    return [...list].sort((a, b) => {
      const x = a[k] instanceof Date ? a[k].getTime() : a[k];
      const y = b[k] instanceof Date ? b[k].getTime() : b[k];
      return (x > y ? 1 : x < y ? -1 : 0) * (dir === 'DESC' ? -1 : 1);
    });
  };
  const repo = {
    rows,
    create: (v: Row) => ({ ...v }),
    save: jest.fn(async (v: Row | Row[]) => {
      const list = Array.isArray(v) ? v : [v];
      for (const r of list) {
        if (!r.id) {
          r.id = `${rows === undefined ? 'x' : 'r'}-${++seq}`;
          r.created_at ??= new Date(Date.now() + seq);
          onSave?.(r);
          rows.push(r);
        } else if (!rows.includes(r)) {
          const i = rows.findIndex((x) => x.id === r.id);
          if (i >= 0) rows[i] = r;
          else rows.push(r);
        }
      }
      return v;
    }),
    find: jest.fn(async (o: Row = {}) => {
      const list = sort(
        rows.filter((r) => matches(r, o.where)),
        o.order,
      );
      return o.take ? list.slice(0, o.take) : list;
    }),
    findOne: jest.fn(
      async (o: Row = {}) =>
        sort(
          rows.filter((r) => matches(r, o.where)),
          o.order,
        )[0] ?? null,
    ),
    count: jest.fn(
      async (o: Row = {}) => rows.filter((r) => matches(r, o.where)).length,
    ),
    update: jest.fn(async (where: Row, patch: Row) => {
      for (const r of rows.filter((x) => matches(x, where)))
        Object.assign(r, patch);
      return { affected: 1 };
    }),
  };
  return repo;
}

describe('WhatsappTemplateBulkJobService', () => {
  let jobRows: Row[];
  let itemRows: Row[];
  let jobs: ReturnType<typeof memoryRepo> & { manager: any };
  let items: ReturnType<typeof memoryRepo>;
  let library: { targetAccount: jest.Mock; adopt: jest.Mock };
  let templates: { submit: jest.Mock };
  let queue: { enqueueWhatsappTemplateBulkSubmit: jest.Mock };
  let settings: Record<string, unknown>;
  /** The shared per-WABA creation ledger (every create path), faked in memory. */
  let budget: { used: number; limit: number; freeAt: jest.Mock };
  let service: WhatsappTemplateBulkJobService;
  /** The local copy adopt() returns per key (the clinic's row on waba-A). */
  let copies: Record<string, Row>;

  const metaError = (meta: Record<string, unknown>) =>
    new AppError(ErrorCode.UNPROCESSABLE_ENTITY, {
      message: 'Meta said no',
      publicContext: { meta },
    });

  beforeEach(() => {
    jobRows = [];
    itemRows = [];
    jobs = memoryRepo(jobRows, (r) => {
      // The partial unique index: one active run per WABA.
      const active = jobRows.some(
        (j) =>
          j.waba_id === r.waba_id &&
          ['queued', 'running', 'waiting'].includes(j.status),
      );
      if (active) throw Object.assign(new Error('dup'), { code: '23505' });
    }) as any;
    items = memoryRepo(itemRows);
    jobs.manager = {
      transaction: async (fn: (m: unknown) => unknown) =>
        fn({
          getRepository: (e: unknown) =>
            e === WhatsappTemplateBulkJob
              ? jobs
              : e === WhatsappTemplateBulkJobItem
                ? items
                : null,
        }),
    };
    copies = {};
    library = {
      targetAccount: jest.fn(async () => ACC),
      adopt: jest.fn(async (_t: string, key: string) => {
        copies[key] ??= {
          id: `tpl-${key}`,
          status: WHATSAPP_TEMPLATE_STATUS.DRAFT,
          provider_template_id: null,
        };
        return { template: copies[key], created: true };
      }),
    };
    budget = {
      used: 0,
      limit: 60,
      freeAt: jest.fn(async () =>
        budget.used >= budget.limit
          ? new Date(Date.now() + 60 * 60_000 + 5_000)
          : null,
      ),
    };
    templates = {
      submit: jest.fn(async (_t: string, id: string) => {
        budget.used++; // WhatsappTemplateService.submit reserves a slot
        const copy = Object.values(copies).find((c) => c.id === id)!;
        copy.status = WHATSAPP_TEMPLATE_STATUS.PENDING_REVIEW;
        copy.provider_template_id = `meta-${id}`;
        return { id, status: WHATSAPP_TEMPLATE_STATUS.PENDING_REVIEW };
      }),
    };
    queue = { enqueueWhatsappTemplateBulkSubmit: jest.fn(async () => ({})) };
    settings = { WHATSAPP_TEMPLATE_BULK_SPACING_MS: 0 };
    service = new WhatsappTemplateBulkJobService(
      jobs as never,
      items as never,
      library as never,
      templates as never,
      queue as never,
      { get: (k: string, d: unknown) => settings[k] ?? d } as never,
      budget as never,
    );
  });

  const start = (keys = KEYS) => service.start(TENANT, { keys }, 'user-1');
  const outcomes = () =>
    [...itemRows].sort((a, b) => a.position - b.position).map((i) => i.outcome);

  describe('start', () => {
    it('pins the run to the account WABA, stores one pending item per key and queues it — no Meta call', async () => {
      const view = await start();
      expect(view).toMatchObject({
        status: 'queued',
        wabaId: 'waba-A',
        accountId: 'acc-a',
        total: 3,
        counts: { pending: 3 },
      });
      expect(
        itemRows.every((i) => i.waba_id === 'waba-A' && i.tenant.id === TENANT),
      ).toBe(true);
      expect(queue.enqueueWhatsappTemplateBulkSubmit).toHaveBeenCalledWith(
        { tenantId: TENANT, bulkJobId: view.id },
        expect.objectContaining({ jobId: expect.stringContaining(view.id) }),
      );
      expect(templates.submit).not.toHaveBeenCalled();
      expect(library.adopt).not.toHaveBeenCalled();
    });

    it('refuses when there is no connected WABA to submit to', async () => {
      library.targetAccount.mockResolvedValueOnce(null);
      await expect(start()).rejects.toMatchObject({
        publicContext: { reason: 'NO_TARGET_WABA' },
      });
      expect(jobRows).toHaveLength(0);
    });

    it('refuses unknown catalog keys up front', async () => {
      await expect(start(['nope_key'])).rejects.toMatchObject({
        publicContext: { reason: 'UNKNOWN_LIBRARY_KEY', keys: ['nope_key'] },
      });
    });

    it('one active run per WABA: a second start is a 409 naming the running job', async () => {
      const first = await start();
      await expect(start()).rejects.toMatchObject({
        code: ErrorCode.CONFLICT,
        publicContext: { reason: 'BULK_JOB_ACTIVE', jobId: first.id },
      });
    });

    it('a queue outage leaves the run STOPPED (resumable), never queued with no worker', async () => {
      queue.enqueueWhatsappTemplateBulkSubmit.mockRejectedValueOnce(
        new Error('redis down'),
      );
      await expect(start()).rejects.toMatchObject({
        publicContext: { reason: 'QUEUE_UNAVAILABLE' },
      });
      expect(jobRows[0]).toMatchObject({
        status: 'stopped',
        stopped_reason: 'QUEUE_UNAVAILABLE',
      });
      expect(outcomes()).toEqual([
        'not_attempted',
        'not_attempted',
        'not_attempted',
      ]);
    });
  });

  describe('runSlice', () => {
    it("submits each new copy once to the run's WABA, storing Meta's status (never approved) per item", async () => {
      const { id } = await start();
      await expect(service.runSlice(TENANT, id)).resolves.toEqual({
        status: 'completed',
      });

      expect(templates.submit).toHaveBeenCalledTimes(3);
      expect(library.adopt).toHaveBeenCalledWith(
        TENANT,
        'appointment_confirmation',
        { accountId: 'acc-a', phoneNumber: undefined, offerUrl: undefined },
        'user-1',
      );
      expect(outcomes()).toEqual(['submitted', 'submitted', 'submitted']);
      expect(
        itemRows.every((i) => i.template_status === 'pending_review'),
      ).toBe(true);
      expect(itemRows.every((i) => i.meta_called_at instanceof Date)).toBe(
        true,
      );
      expect(jobRows[0]).toMatchObject({
        status: 'completed',
        finished_at: expect.any(Date),
      });
    });

    it('never re-sends a copy already with Meta', async () => {
      copies.appointment_confirmation = {
        id: 'tpl-sent',
        status: 'approved',
        provider_template_id: 'meta-1',
      };
      const { id } = await start();
      await service.runSlice(TENANT, id);
      expect(outcomes()[0]).toBe('already_submitted');
      expect(itemRows.find((i) => i.position === 0)).toMatchObject({
        template_status: 'approved',
      });
      expect(templates.submit).toHaveBeenCalledTimes(2);
    });

    it('a redelivered in-flight item whose copy reached Meta is recorded as submitted, not sent again', async () => {
      const { id } = await start(['appointment_confirmation']);
      itemRows[0].outcome = 'submitting';
      copies.appointment_confirmation = {
        id: 'tpl-x',
        status: 'pending_review',
        provider_template_id: 'meta-x',
      };
      await service.runSlice(TENANT, id);
      expect(templates.submit).not.toHaveBeenCalled();
      expect(outcomes()).toEqual(['submitted']);
    });

    it('paces to the per-WABA hourly budget: waits (resumes by itself) instead of exceeding it', async () => {
      budget.limit = 2;
      const { id } = await start();
      queue.enqueueWhatsappTemplateBulkSubmit.mockClear();

      await expect(service.runSlice(TENANT, id)).resolves.toEqual({
        status: 'waiting',
      });

      expect(templates.submit).toHaveBeenCalledTimes(2);
      expect(outcomes()).toEqual(['submitted', 'submitted', 'pending']);
      const job = jobRows[0];
      expect(job.status).toBe('waiting');
      const wait = job.next_run_at.getTime() - Date.now();
      expect(wait).toBeGreaterThan(59 * 60_000);
      expect(wait).toBeLessThanOrEqual(60 * 60_000 + 10_000);
      const [, opts] = queue.enqueueWhatsappTemplateBulkSubmit.mock.calls[0];
      expect(opts.delay).toBeGreaterThan(59 * 60_000);
    });

    it('counts create calls made OUTSIDE this run (single submits on the WABA): a spent budget waits, no Meta call', async () => {
      budget.used = budget.limit;
      const { id } = await start(['appointment_confirmation']);
      await expect(service.runSlice(TENANT, id)).resolves.toEqual({
        status: 'waiting',
      });
      expect(budget.freeAt).toHaveBeenCalledWith('waba-A');
      expect(templates.submit).not.toHaveBeenCalled();
      expect(outcomes()).toEqual(['pending']);
    });

    it('submits through the shared ledger as source "bulk", pinned to the run’s own account (WABA)', async () => {
      const { id } = await start(['appointment_confirmation']);
      await service.runSlice(TENANT, id);
      expect(templates.submit).toHaveBeenCalledWith(
        TENANT,
        'tpl-appointment_confirmation',
        'user-1',
        'bulk',
        'acc-a',
      );
    });

    it('a slot taken between the check and the call (budget refusal) is a WAIT, not a failure', async () => {
      const retryAt = new Date(Date.now() + 30 * 60_000);
      templates.submit.mockRejectedValueOnce(
        new AppError(ErrorCode.RATE_LIMITED, {
          message: 'budget',
          publicContext: {
            reason: 'WABA_CREATE_BUDGET_EXHAUSTED',
            retryAt: retryAt.toISOString(),
          },
        }),
      );
      const { id } = await start();
      queue.enqueueWhatsappTemplateBulkSubmit.mockClear();
      await expect(service.runSlice(TENANT, id)).resolves.toEqual({
        status: 'waiting',
      });
      expect(outcomes()).toEqual(['pending', 'pending', 'pending']);
      expect(jobRows[0].status).toBe('waiting');
      // Not a Meta refusal: the transient-backoff counter is untouched.
      expect(jobRows[0].transient_retries ?? 0).toBe(0);
      expect(jobRows[0].next_run_at.getTime()).toBe(retryAt.getTime());
      const [, opts] = queue.enqueueWhatsappTemplateBulkSubmit.mock.calls[0];
      expect(opts.delay).toBeGreaterThan(29 * 60_000);
    });

    it.each([
      [
        { kind: 'rate_limited', retriable: true, metaCode: 4 },
        'META_RATE_LIMITED',
      ],
      [
        { kind: 'unavailable', retriable: true, httpStatus: 503 },
        'META_UNAVAILABLE',
      ],
    ])(
      'a transient Meta answer (%j) backs off and keeps the item pending',
      async (meta, _reason) => {
        templates.submit.mockRejectedValueOnce(metaError(meta));
        const { id } = await start();
        queue.enqueueWhatsappTemplateBulkSubmit.mockClear();

        await expect(service.runSlice(TENANT, id)).resolves.toEqual({
          status: 'waiting',
        });

        expect(outcomes()).toEqual(['pending', 'pending', 'pending']);
        expect(jobRows[0]).toMatchObject({
          status: 'waiting',
          transient_retries: 1,
        });
        const [, opts] = queue.enqueueWhatsappTemplateBulkSubmit.mock.calls[0];
        expect(opts.delay).toBeGreaterThanOrEqual(4.9 * 60_000);
      },
    );

    it('stops after 5 transient backoffs in a row, for a human to look at', async () => {
      templates.submit.mockRejectedValue(
        metaError({ kind: 'rate_limited', metaCode: 4 }),
      );
      const { id } = await start();
      jobRows[0].transient_retries = 5;
      await expect(service.runSlice(TENANT, id)).resolves.toEqual({
        status: 'stopped',
      });
      expect(jobRows[0]).toMatchObject({
        status: 'stopped',
        stopped_reason: 'META_RATE_LIMITED',
      });
      expect(outcomes()).toEqual([
        'not_attempted',
        'not_attempted',
        'not_attempted',
      ]);
    });

    it.each([
      [
        { kind: 'rejected', retriable: false, metaCode: 200 },
        'META_ACCESS_DENIED',
      ],
      [
        { kind: 'rejected', metaCode: 100, metaSubcode: 2388019 },
        'META_TEMPLATE_LIMIT',
      ],
      [
        { kind: 'timeout', retriable: true, outcomeUnknown: true },
        'META_OUTCOME_UNKNOWN',
      ],
    ])(
      'stops on %j: that item fails, the rest are not attempted (%s)',
      async (meta, reason) => {
        templates.submit
          .mockResolvedValueOnce({
            id: 'tpl-appointment_confirmation',
            status: 'pending_review',
          })
          .mockRejectedValueOnce(metaError(meta));
        const { id } = await start();
        await expect(service.runSlice(TENANT, id)).resolves.toEqual({
          status: 'stopped',
        });
        expect(outcomes()).toEqual(['submitted', 'failed', 'not_attempted']);
        expect(jobRows[0]).toMatchObject({
          status: 'stopped',
          stopped_reason: reason,
        });
      },
    );

    it('a template Meta refuses on its own merits fails alone; the run goes on', async () => {
      templates.submit.mockRejectedValueOnce(
        metaError({
          kind: 'rejected',
          metaCode: 100,
          metaDetail: 'Body exceeds the character limit',
        }),
      );
      const { id } = await start();
      await expect(service.runSlice(TENANT, id)).resolves.toEqual({
        status: 'completed',
      });
      expect(outcomes()).toEqual(['failed', 'submitted', 'submitted']);
      expect(itemRows.find((i) => i.position === 0)!.error).toMatchObject({
        code: ErrorCode.UNPROCESSABLE_ENTITY,
      });
    });

    it('an adopt refusal (e.g. a setup value missing) fails that item only', async () => {
      library.adopt.mockRejectedValueOnce(
        new AppError(ErrorCode.UNPROCESSABLE_ENTITY, {
          message: 'needs an offer link',
          publicContext: { reason: 'NEEDS_SETUP' },
        }),
      );
      const { id } = await start();
      await service.runSlice(TENANT, id);
      expect(outcomes()).toEqual(['failed', 'submitted', 'submitted']);
      expect(itemRows.find((i) => i.position === 0)!.error).toMatchObject({
        reason: 'NEEDS_SETUP',
      });
    });

    it('does nothing for another tenant (tenant isolation)', async () => {
      const { id } = await start();
      await expect(service.runSlice(OTHER, id)).resolves.toEqual({
        status: 'missing',
      });
      expect(templates.submit).not.toHaveBeenCalled();
    });

    it('an early duplicate of a waiting run does nothing', async () => {
      const { id } = await start();
      jobRows[0].status = 'waiting';
      jobRows[0].next_run_at = new Date(Date.now() + 30 * 60_000);
      await expect(service.runSlice(TENANT, id)).resolves.toEqual({
        status: 'waiting',
      });
      expect(templates.submit).not.toHaveBeenCalled();
    });
  });

  describe('cancel / resume / worker failure', () => {
    it('cancel stops the remaining items; a later slice sends nothing', async () => {
      const { id } = await start();
      const view = await service.cancel(TENANT, id);
      expect(view).toMatchObject({
        status: 'cancelled',
        counts: { not_attempted: 3 },
      });
      await service.runSlice(TENANT, id);
      expect(templates.submit).not.toHaveBeenCalled();
    });

    it('resume re-queues only the not-attempted items of a stopped run', async () => {
      templates.submit
        .mockResolvedValueOnce({
          id: 'tpl-appointment_confirmation',
          status: 'pending_review',
        })
        .mockRejectedValueOnce(metaError({ kind: 'rejected', metaCode: 200 }));
      const { id } = await start();
      await service.runSlice(TENANT, id);
      queue.enqueueWhatsappTemplateBulkSubmit.mockClear();

      const view = await service.resume(TENANT, id);
      expect(view).toMatchObject({ status: 'queued', stoppedReason: null });
      expect(outcomes()).toEqual(['submitted', 'failed', 'pending']);
      expect(queue.enqueueWhatsappTemplateBulkSubmit).toHaveBeenCalledTimes(1);
    });

    it('resume refuses a run that is not stopped or cancelled', async () => {
      const { id } = await start();
      await expect(service.resume(TENANT, id)).rejects.toMatchObject({
        code: ErrorCode.CONFLICT,
        publicContext: { reason: 'NOT_RESUMABLE' },
      });
    });

    it('a worker that gave up leaves the run STOPPED, so it never blocks the WABA', async () => {
      const { id } = await start();
      await service.markWorkerFailed(TENANT, id);
      expect(jobRows[0]).toMatchObject({
        status: 'stopped',
        stopped_reason: 'WORKER_FAILED',
      });
      await expect(start()).resolves.toMatchObject({ status: 'queued' });
    });

    it('another tenant can neither read, cancel nor resume the run', async () => {
      const { id } = await start();
      await expect(service.get(OTHER, id)).rejects.toMatchObject({
        code: ErrorCode.NOT_FOUND,
      });
      await expect(service.cancel(OTHER, id)).rejects.toMatchObject({
        code: ErrorCode.NOT_FOUND,
      });
      await expect(service.resume(OTHER, id)).rejects.toMatchObject({
        code: ErrorCode.NOT_FOUND,
      });
      await expect(service.list(OTHER)).resolves.toEqual([]);
    });
  });
});
