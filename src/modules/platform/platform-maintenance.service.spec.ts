import { PlatformMaintenanceService } from './platform-maintenance.service';

/** A repo whose delete builder reports successive `affected` counts and records the SQL it was given. */
function fakeRepo(counts: number[]) {
  const wheres: string[] = [];
  const params: Array<Record<string, unknown>> = [];
  let call = 0;
  const qb: any = {
    delete: () => qb,
    where: (sql: string) => {
      wheres.push(sql);
      return qb;
    },
    setParameters: (p: Record<string, unknown>) => {
      params.push(p);
      return qb;
    },
    execute: async () => ({ affected: counts[call++] ?? 0 }),
  };
  return { repo: { createQueryBuilder: () => qb } as any, wheres, params, calls: () => call };
}

const config = (env: Record<string, string> = {}) => ({ get: (k: string) => env[k] }) as any;

describe('PlatformMaintenanceService.purgeOldLogs', () => {
  it('repeats a table until a batch comes back short, and sums the passes', async () => {
    const api = fakeRepo([5000, 5000, 120]);
    const hook = fakeRepo([0]);
    const outbox = fakeRepo([0]);
    const svc = new PlatformMaintenanceService(api.repo, hook.repo, outbox.repo, config());
    const res = await svc.purgeOldLogs(5000);
    expect(res).toEqual({ apiLogs: 10120, webhookLogs: 0, outboxJobs: 0 });
    expect(api.calls()).toBe(3);
  });

  it('is bounded per run so a huge backlog cannot pin the connection pool', async () => {
    const api = fakeRepo(new Array(500).fill(5000));
    const svc = new PlatformMaintenanceService(api.repo, fakeRepo([0]).repo, fakeRepo([0]).repo, config());
    await svc.purgeOldLogs(5000);
    expect(api.calls()).toBe(40);
  });

  it('only ever deletes PUBLISHED outbox rows, by published_at', async () => {
    const outbox = fakeRepo([3]);
    const svc = new PlatformMaintenanceService(fakeRepo([0]).repo, fakeRepo([0]).repo, outbox.repo, config());
    const res = await svc.purgeOldLogs();
    expect(res.outboxJobs).toBe(3);
    expect(outbox.wheres[0]).toContain('FROM outbox_jobs');
    expect(outbox.wheres[0]).toContain('published_at < :cutoff');
    expect(outbox.wheres[0]).toContain("status = 'PUBLISHED'");
    expect(outbox.wheres[0]).not.toMatch(/PENDING|PUBLISHING|FAILED/);
  });

  it('keeps published outbox rows for 14 days by default, and honours the override', async () => {
    const def = fakeRepo([1]);
    await new PlatformMaintenanceService(fakeRepo([0]).repo, fakeRepo([0]).repo, def.repo, config()).purgeOldLogs();
    const days = (Date.now() - (def.params[0].cutoff as Date).getTime()) / 86_400_000;
    expect(Math.round(days)).toBe(14);

    const over = fakeRepo([1]);
    await new PlatformMaintenanceService(
      fakeRepo([0]).repo,
      fakeRepo([0]).repo,
      over.repo,
      config({ OUTBOX_PUBLISHED_RETENTION_DAYS: '30' }),
    ).purgeOldLogs();
    const overDays = (Date.now() - (over.params[0].cutoff as Date).getTime()) / 86_400_000;
    expect(Math.round(overDays)).toBe(30);
  });
});
