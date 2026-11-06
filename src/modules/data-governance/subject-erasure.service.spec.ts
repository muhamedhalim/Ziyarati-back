import { SubjectErasureService } from './subject-erasure.service';

/**
 * P2-05 - what the patient-erasure service promises about stored files now that it can no longer remove
 * object versions itself. The database, the query runner and the purge-request writer are doubles (the
 * real-database behaviour of the erasure plan is covered by test/integration/subject-erasure.int-spec.ts,
 * which needs PostgreSQL).
 */
const TENANT = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
const CUSTOMER = 'dddddddd-dddd-dddd-dddd-dddddddddddd';
const KEYS = [`${TENANT}/customer-file/1.pdf`, `${TENANT}/customer-file/2.pdf`];

function build(
  opts: {
    files?: Array<{ storage_key: string | null; file_url: string | null }>;
    failStepAt?: number;
  } = {},
) {
  const events: string[] = [];
  let stepCalls = 0;
  const manager = { tag: 'tx-manager' };
  const qr = {
    manager,
    isTransactionActive: false,
    connect: jest.fn(async () => events.push('connect')),
    release: jest.fn(async () => events.push('release')),
    startTransaction: jest.fn(async () => {
      qr.isTransactionActive = true;
      events.push('begin');
    }),
    commitTransaction: jest.fn(async () => {
      qr.isTransactionActive = false;
      events.push('commit');
    }),
    rollbackTransaction: jest.fn(async () => {
      qr.isTransactionActive = false;
      events.push('rollback');
    }),
    query: jest.fn(
      async (sql: string, _params?: unknown[], useStructure?: boolean) => {
        if (sql.includes('FROM "customers" WHERE "id"')) {
          return [{ phone: '+966500000001', whatsapp_id: null, email: null }];
        }
        if (sql.includes('FROM "customer_files"')) {
          return (
            opts.files ?? KEYS.map((k) => ({ storage_key: k, file_url: null }))
          );
        }
        if (useStructure) {
          stepCalls += 1;
          if (opts.failStepAt === stepCalls) throw new Error('step failed');
          return { affected: 1 };
        }
        return [{ n: 0 }];
      },
    ),
  };
  const evidenceSaved: Array<Record<string, any>> = [];
  const repo = {
    create: (v: Record<string, unknown>) => ({ ...v }),
    save: jest.fn(async (v: Record<string, any>) => {
      evidenceSaved.push(v);
      return { ...v };
    }),
  };
  const dataSource = {
    createQueryRunner: () => qr,
    getRepository: () => repo,
  };
  const purge = {
    requestErasurePurge: jest.fn(async () => {
      events.push('purge-requested');
    }),
  };
  const svc = new SubjectErasureService(dataSource as never, purge as never);
  jest.spyOn((svc as any).logger, 'error').mockImplementation(() => undefined);
  return { svc, qr, purge, events, evidenceSaved, manager };
}

describe('SubjectErasureService - stored files (P2-05)', () => {
  it('queues the purge INSIDE the erasure transaction, before the commit', async () => {
    const { svc, events, purge, manager } = build();
    await svc.erase(TENANT, CUSTOMER, {
      clinical: 'erase',
      requestId: 'dsr-1',
      performedByUserId: 'u1',
    });

    expect(purge.requestErasurePurge).toHaveBeenCalledTimes(1);
    const [req, mgr] = purge.requestErasurePurge.mock.calls[0] as unknown as [
      Record<string, any>,
      unknown,
    ];
    expect(mgr).toBe(manager); // the transaction's manager, not a separate connection
    expect(req).toMatchObject({
      tenantId: TENANT,
      customerId: CUSTOMER,
      requestId: 'dsr-1',
      clinical: 'erase',
      keys: KEYS,
      actorId: 'u1',
    });
    expect(events.indexOf('purge-requested')).toBeGreaterThan(
      events.indexOf('begin'),
    );
    expect(events.indexOf('purge-requested')).toBeLessThan(
      events.indexOf('commit'),
    );
  });

  it('never reports COMPLETED while files are outstanding: PARTIAL with a "queued" storage entry', async () => {
    const { svc } = build();
    const out = await svc.erase(TENANT, CUSTOMER, { clinical: 'erase' });
    expect(out.status).toBe('PARTIAL');
    const storage = out.report.stores.find((s) => s.store === 'storage')!;
    expect(storage).toMatchObject({ action: 'queued', affected: 2 });
    // It must not claim deletion of the files.
    expect(
      out.report.stores.some(
        (s) => s.store === 'storage' && s.action === 'deleted',
      ),
    ).toBe(false);
  });

  it('persists the evidence record under the id the queued job references', async () => {
    const { svc, purge, evidenceSaved } = build();
    const out = await svc.erase(TENANT, CUSTOMER, { clinical: 'erase' });
    const queuedEvidenceId = (
      purge.requestErasurePurge.mock.calls[0] as any[]
    )[0].evidenceId;
    expect(evidenceSaved).toHaveLength(1);
    expect(evidenceSaved[0].id).toBe(queuedEvidenceId);
    expect(out.evidenceId).toBe(queuedEvidenceId);
    expect(evidenceSaved[0]).toMatchObject({
      status: 'PARTIAL',
      scope: 'SUBJECT',
      tenant_id: TENANT,
    });
    // Counts and names only - no object key in the evidence.
    expect(JSON.stringify(evidenceSaved[0].report)).not.toContain(TENANT);
  });

  it('runs the onStoragePending hook in the same transaction, after the purge request', async () => {
    const { svc, events, manager } = build();
    const seen: unknown[] = [];
    await svc.erase(TENANT, CUSTOMER, {
      clinical: 'erase',
      onStoragePending: async (m, ctx) => {
        seen.push(m, ctx.evidenceId);
        events.push('hook');
      },
    });
    expect(seen[0]).toBe(manager);
    expect(events.indexOf('hook')).toBeGreaterThan(
      events.indexOf('purge-requested'),
    );
    expect(events.indexOf('hook')).toBeLessThan(events.indexOf('commit'));
  });

  it('a dry run queues nothing and rolls back', async () => {
    const { svc, purge, events, evidenceSaved } = build();
    const out = await svc.erase(TENANT, CUSTOMER, {
      clinical: 'erase',
      dryRun: true,
    });
    expect(purge.requestErasurePurge).not.toHaveBeenCalled();
    expect(events).toContain('rollback');
    expect(events).not.toContain('commit');
    expect(evidenceSaved).toHaveLength(0);
    expect(out.report.stores.find((s) => s.store === 'storage')).toMatchObject({
      action: 'retained',
    });
  });

  it('retaining clinical records touches no files, so the erasure is COMPLETED immediately', async () => {
    const { svc, purge } = build();
    const out = await svc.erase(TENANT, CUSTOMER, { clinical: 'retain' });
    expect(purge.requestErasurePurge).not.toHaveBeenCalled();
    expect(out.status).toBe('COMPLETED');
  });

  it('a patient with no stored files is COMPLETED immediately', async () => {
    const { svc, purge } = build({ files: [] });
    const out = await svc.erase(TENANT, CUSTOMER, { clinical: 'erase' });
    expect(purge.requestErasurePurge).not.toHaveBeenCalled();
    expect(out.status).toBe('COMPLETED');
  });

  it('ignores a legacy external URL and any key outside the tenant prefix', async () => {
    const { svc, purge } = build({
      files: [
        { storage_key: null, file_url: 'https://legacy.example.com/x.pdf' },
        {
          storage_key:
            'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb/customer-file/9.pdf',
          file_url: null,
        },
        { storage_key: KEYS[0], file_url: null },
      ],
    });
    await svc.erase(TENANT, CUSTOMER, { clinical: 'erase' });
    expect((purge.requestErasurePurge.mock.calls[0] as any[])[0].keys).toEqual([
      KEYS[0],
    ]);
  });

  it('a failure after the purge request rolls the request back with the deletion (nothing is purged for rows that still exist)', async () => {
    const { svc, purge, events, evidenceSaved } = build({ failStepAt: 2 });
    await expect(
      svc.erase(TENANT, CUSTOMER, { clinical: 'erase' }),
    ).rejects.toThrow('step failed');
    // The request is written last, only if every step succeeded; the failure happened before it.
    expect(purge.requestErasurePurge).not.toHaveBeenCalled();
    expect(events).toContain('rollback');
    expect(events).not.toContain('commit');
    expect(evidenceSaved).toHaveLength(0);
  });

  it('if recording the purge request itself fails, the whole erasure rolls back', async () => {
    const { svc, purge, events } = build();
    purge.requestErasurePurge.mockRejectedValueOnce(
      new Error('outbox insert failed'),
    );
    await expect(
      svc.erase(TENANT, CUSTOMER, { clinical: 'erase' }),
    ).rejects.toThrow('outbox insert failed');
    expect(events).toContain('rollback');
    expect(events).not.toContain('commit');
  });

  it('requires an explicit clinical choice (unchanged)', async () => {
    const { svc } = build();
    await expect(
      svc.erase(TENANT, CUSTOMER, {} as never),
    ).rejects.toMatchObject({
      message: expect.stringContaining('retained or erased'),
    });
  });
});
