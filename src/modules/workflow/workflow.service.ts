import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, FindOptionsWhere, ILike, Repository } from 'typeorm';

import {
  Workflow,
  WorkflowConditionSpec,
} from '../../entities/Workflows/Workflow';
import {
  WorkflowRun,
  WorkflowActionResult,
} from '../../entities/Workflows/WorkflowRun';
import { Tenant } from '../../entities/SaaS-Core/Tenant';
import { OutboxJob } from '../../entities/Campaigns/OutboxJob';
import { AppError, ErrorCode } from '../../common/errors';
import { QUEUE, JOB } from '../../queue/queue.constants';

import { CreateWorkflowDto } from './dto/create-workflow.dto';
import { UpdateWorkflowDto } from './dto/update-workflow.dto';
import { WorkflowFilterDto } from './dto/workflow-filter.dto';
<<<<<<< HEAD
import { WORKFLOW_OPERATOR, WORKFLOW_RUN_STATUS, WORKFLOW_ACTION_CLAIM_STALE_MS } from './workflow.constants';
=======
import {
  WORKFLOW_OPERATOR,
  WORKFLOW_RUN_STATUS,
  WORKFLOW_ACTION_CLAIM_STALE_MS,
} from './workflow.constants';
>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4

/**
 * Tenant-scoped CRUD for workflows + the run lifecycle (create / evaluate
 * conditions / record outcomes). Holds NO action logic — execution lives in the
 * WorkflowActionExecutor, which delegates to the existing domain services.
 */
@Injectable()
export class WorkflowService {
  constructor(
<<<<<<< HEAD
    @InjectRepository(Workflow) private readonly workflows: Repository<Workflow>,
    @InjectRepository(WorkflowRun) private readonly runs: Repository<WorkflowRun>,
=======
    @InjectRepository(Workflow)
    private readonly workflows: Repository<Workflow>,
    @InjectRepository(WorkflowRun)
    private readonly runs: Repository<WorkflowRun>,
>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4
    private readonly dataSource: DataSource,
  ) {}

  // ─────────────────────────────── CRUD ──────────────────────────────────── //

  async create(tenantId: string, dto: CreateWorkflowDto): Promise<Workflow> {
    const row = this.workflows.create({
      tenant: { id: tenantId } as Tenant,
      name: dto.name,
      description: dto.description,
      trigger_event: dto.triggerEvent,
      is_active: dto.isActive ?? true,
      conditions: dto.conditions,
      actions: dto.actions,
    });
    return this.workflows.save(row);
  }

  async findAll(tenantId: string, filter: WorkflowFilterDto) {
    const where: FindOptionsWhere<Workflow> = { tenant: { id: tenantId } };
    if (filter.triggerEvent) where.trigger_event = filter.triggerEvent;
    if (filter.isActive !== undefined)
      where.is_active = filter.isActive === 'true';
    if (filter.q) where.name = ILike(`%${filter.q}%`);

    const [data, total] = await this.workflows.findAndCount({
      where,
      order: { created_at: 'DESC' },
      skip: (filter.page - 1) * filter.limit,
      take: filter.limit,
    });
    return { data, total, page: filter.page, limit: filter.limit };
  }

  /** Copies a workflow (name suffixed, starts INACTIVE so it can be reviewed first). */
  async duplicate(tenantId: string, id: string): Promise<Workflow> {
    const source = await this.findOne(tenantId, id);
    const copy = this.workflows.create({
      tenant: { id: tenantId } as Tenant,
      name: `${source.name} (copy)`,
      description: source.description,
      trigger_event: source.trigger_event,
      is_active: false,
      conditions: source.conditions,
      actions: source.actions,
    });
    return this.workflows.save(copy);
  }

  async findOne(tenantId: string, id: string): Promise<Workflow> {
    const row = await this.workflows.findOne({
      where: { id, tenant: { id: tenantId } },
    });
    if (!row)
      throw new AppError(ErrorCode.NOT_FOUND, {
        message: 'Workflow not found',
      });
    return row;
  }

  async update(
    tenantId: string,
    id: string,
    dto: UpdateWorkflowDto,
  ): Promise<Workflow> {
    const row = await this.findOne(tenantId, id);
    if (dto.name !== undefined) row.name = dto.name;
    if (dto.description !== undefined) row.description = dto.description;
    if (dto.triggerEvent !== undefined) row.trigger_event = dto.triggerEvent;
    if (dto.isActive !== undefined) row.is_active = dto.isActive;
    if (dto.conditions !== undefined) row.conditions = dto.conditions;
    if (dto.actions !== undefined) row.actions = dto.actions;
    return this.workflows.save(row);
  }

  async remove(
    tenantId: string,
    id: string,
  ): Promise<{ id: string; deleted: true }> {
    const row = await this.findOne(tenantId, id);
    await this.workflows.remove(row);
    return { id, deleted: true };
  }

  // ─────────────────────────── Engine helpers ────────────────────────────── //

  /** Active workflows for a tenant + trigger — consumed by the event listener. */
  findActiveByTrigger(tenantId: string, trigger: string): Promise<Workflow[]> {
    return this.workflows.find({
      where: {
        tenant: { id: tenantId },
        trigger_event: trigger,
        is_active: true,
      },
      order: { created_at: 'ASC' },
    });
  }

  /**
   * Whether this workflow already has a real (non-dry-run) run for one
   * date-driven occurrence — e.g. `{customerId}:{date}` for a birthday. The
   * listener uses it to make a repeated sweep idempotent. Tenant-scoped.
   */
  async hasRunForOccurrence(
    tenantId: string,
    workflowId: string,
    occurrenceKey: string,
  ): Promise<boolean> {
    const rows: unknown[] = await this.dataSource.query(
      `SELECT 1 FROM workflow_runs
       WHERE "tenantId" = $1 AND "workflowId" = $2 AND dry_run = false
         AND context->>'occurrenceKey' = $3
       LIMIT 1`,
      [tenantId, workflowId, occurrenceKey],
    );
    return Array.isArray(rows) && rows.length > 0;
  }

  /** Load a workflow by id WITHOUT tenant scoping (worker already trusts the run). */
  findByIdInternal(id: string): Promise<Workflow | null> {
    return this.workflows.findOne({ where: { id } });
  }

  /**
   * @deprecated kept only for any external caller that hasn't migrated;
   * production call sites use `createRunWithOutbox` (see its docstring). Does
   * NOT enqueue anything — a caller using this directly must enqueue itself.
   */
  createRun(
    tenantId: string,
    workflow: Workflow,
    context: Record<string, unknown>,
  ): Promise<WorkflowRun> {
    return this.runs.save(
      this.runs.create({
        tenant: { id: tenantId } as Tenant,
        workflow: { id: workflow.id } as Workflow,
        trigger_event: workflow.trigger_event,
        status: WORKFLOW_RUN_STATUS.PENDING,
        context,
        results: [],
      }),
    );
  }

  /**
   * Create a run AND its enqueue-intent in ONE transaction via the
   * transactional outbox (Phase 0 — see docs/CACHING_QUEUES_AUDIT.md §0.5
   * item 4 / original audit H6 and §10). Replaces the previous
   * `createRun()` + `queue.enqueueWorkflowRun()` two-step, which had no
   * recovery path if the process died between the run's commit and the
   * enqueue — a run could sit PENDING forever with nothing to ever start it.
   */
  async createRunWithOutbox(
    tenantId: string,
    workflow: Workflow,
    context: Record<string, unknown>,
    correlationId?: string,
<<<<<<< HEAD
=======
    dryRun = false,
>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4
  ): Promise<WorkflowRun> {
    return this.dataSource.transaction(async (mgr) => {
      const run = await mgr.save(
        mgr.create(WorkflowRun, {
          tenant: { id: tenantId } as Tenant,
          workflow: { id: workflow.id } as Workflow,
          trigger_event: workflow.trigger_event,
          status: WORKFLOW_RUN_STATUS.PENDING,
          context,
          results: [],
<<<<<<< HEAD
=======
          dry_run: dryRun,
>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4
        }),
      );
      await mgr.save(
        mgr.create(OutboxJob, {
          queue: QUEUE.WORKFLOW,
          job_name: JOB.WORKFLOW_RUN,
          dedupe_key: `wf-run-${run.id}`,
          payload: { tenantId, runId: run.id, correlationId },
        }),
      );
      return run;
    });
  }

<<<<<<< HEAD
  async getRunWithWorkflow(runId: string): Promise<{ run: WorkflowRun; workflow: Workflow } | null> {
    const run = await this.runs.findOne({ where: { id: runId }, relations: { workflow: true } });
=======
  async getRunWithWorkflow(
    runId: string,
  ): Promise<{ run: WorkflowRun; workflow: Workflow } | null> {
    const run = await this.runs.findOne({
      where: { id: runId },
      relations: { workflow: true },
    });
>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4
    if (!run || !run.workflow) return null;
    // relations gives a shallow workflow; reload to guarantee jsonb columns present.
    const workflow = await this.findByIdInternal(run.workflow.id);
    if (!workflow) return null;
    return { run, workflow };
  }

  async markRunning(runId: string): Promise<void> {
    await this.runs.update(
      { id: runId },
      { status: WORKFLOW_RUN_STATUS.RUNNING },
    );
  }

  /**
   * ATOMIC CLAIM for one action (gap-closure pass — see
   * docs/CACHING_QUEUES_AUDIT.md §0.8.3). Replaces the prior check-then-execute
   * guard (`handleAction` reading `run.results` in memory, then calling
   * `executor.execute` — two concurrent deliveries of the SAME action could
   * both observe "nothing recorded yet" and both run the side effect).
   *
   * A single conditional `UPDATE ... WHERE NOT EXISTS (...)` does the
   * check-and-write in ONE statement: Postgres row-level locking means a
   * second concurrent call blocks until the first commits, then re-evaluates
   * the same WHERE clause against the now-updated row — so at most one caller
   * ever observes `true`. The claim entry (`status: 'IN_PROGRESS'`) replaces
   * any prior entry for the same index (so the array keeps exactly one entry
   * per index, same invariant `appendResult` maintains), UNLESS that prior
   * entry is itself a NON-STALE IN_PROGRESS or a terminal SUCCEEDED/SKIPPED —
   * those block the claim. A prior FAILED entry, or a STALE IN_PROGRESS
   * (older than `staleAfterMs` — the claim owner crashed without ever writing
   * a terminal result), does not block: both are legitimate retry cases.
   *
   * Returns true iff THIS call won the claim and must now run the action;
   * false means some other call already owns it (or already finished it).
   */
  async claimAction(
    runId: string,
    actionIndex: number,
    type: string,
    staleAfterMs = WORKFLOW_ACTION_CLAIM_STALE_MS,
  ): Promise<boolean> {
    const claim: WorkflowActionResult = {
      index: actionIndex,
      type,
      status: 'IN_PROGRESS',
      at: new Date().toISOString(),
    };
    const staleCutoff = new Date(Date.now() - staleAfterMs).toISOString();
    // NOTE: `DataSource.query()` for an UPDATE/DELETE returns a TUPLE
    // `[rows, affectedRowCount]` (see TypeORM's PostgresQueryRunner), not the
    // rows array directly — only a plain SELECT returns rows unwrapped.
    const [rows]: [Array<{ id: string }>, number] = await this.dataSource.query(
      `UPDATE workflow_runs
       SET results = (
         SELECT COALESCE(jsonb_agg(elem), '[]'::jsonb)
         FROM jsonb_array_elements(COALESCE(results, '[]'::jsonb)) AS elem
         WHERE (elem->>'index')::int <> $2
       ) || $4::jsonb
       WHERE id = $1
         AND NOT EXISTS (
           SELECT 1
           FROM jsonb_array_elements(COALESCE(results, '[]'::jsonb)) AS elem
           WHERE (elem->>'index')::int = $2
             AND elem->>'status' <> 'FAILED'
             AND NOT (elem->>'status' = 'IN_PROGRESS' AND (elem->>'at')::timestamptz < $3::timestamptz)
         )
       RETURNING id`,
      [runId, actionIndex, staleCutoff, JSON.stringify([claim])],
    );
    return Array.isArray(rows) && rows.length > 0;
  }

  /**
   * ATOMIC CLAIM for one action (gap-closure pass — see
   * docs/CACHING_QUEUES_AUDIT.md §0.8.3). Replaces the prior check-then-execute
   * guard (`handleAction` reading `run.results` in memory, then calling
   * `executor.execute` — two concurrent deliveries of the SAME action could
   * both observe "nothing recorded yet" and both run the side effect).
   *
   * A single conditional `UPDATE ... WHERE NOT EXISTS (...)` does the
   * check-and-write in ONE statement: Postgres row-level locking means a
   * second concurrent call blocks until the first commits, then re-evaluates
   * the same WHERE clause against the now-updated row — so at most one caller
   * ever observes `true`. The claim entry (`status: 'IN_PROGRESS'`) replaces
   * any prior entry for the same index (so the array keeps exactly one entry
   * per index, same invariant `appendResult` maintains), UNLESS that prior
   * entry is itself a NON-STALE IN_PROGRESS or a terminal SUCCEEDED/SKIPPED —
   * those block the claim. A prior FAILED entry, or a STALE IN_PROGRESS
   * (older than `staleAfterMs` — the claim owner crashed without ever writing
   * a terminal result), does not block: both are legitimate retry cases.
   *
   * Returns true iff THIS call won the claim and must now run the action;
   * false means some other call already owns it (or already finished it).
   */
  async claimAction(
    runId: string,
    actionIndex: number,
    type: string,
    staleAfterMs = WORKFLOW_ACTION_CLAIM_STALE_MS,
  ): Promise<boolean> {
    const claim: WorkflowActionResult = {
      index: actionIndex,
      type,
      status: 'IN_PROGRESS',
      at: new Date().toISOString(),
    };
    const staleCutoff = new Date(Date.now() - staleAfterMs).toISOString();
    // NOTE: `DataSource.query()` for an UPDATE/DELETE returns a TUPLE
    // `[rows, affectedRowCount]` (see TypeORM's PostgresQueryRunner), not the
    // rows array directly — only a plain SELECT returns rows unwrapped.
    const [rows]: [Array<{ id: string }>, number] = await this.dataSource.query(
      `UPDATE workflow_runs
       SET results = (
         SELECT COALESCE(jsonb_agg(elem), '[]'::jsonb)
         FROM jsonb_array_elements(COALESCE(results, '[]'::jsonb)) AS elem
         WHERE (elem->>'index')::int <> $2
       ) || $4::jsonb
       WHERE id = $1
         AND NOT EXISTS (
           SELECT 1
           FROM jsonb_array_elements(COALESCE(results, '[]'::jsonb)) AS elem
           WHERE (elem->>'index')::int = $2
             AND elem->>'status' <> 'FAILED'
             AND NOT (elem->>'status' = 'IN_PROGRESS' AND (elem->>'at')::timestamptz < $3::timestamptz)
         )
       RETURNING id`,
      [runId, actionIndex, staleCutoff, JSON.stringify([claim])],
    );
    return Array.isArray(rows) && rows.length > 0;
  }

  /**
   * Record one action outcome (audit) — idempotent per action index, so a
   * retried action REPLACES its prior result rather than appending a duplicate.
   */
  async appendResult(
    runId: string,
    result: WorkflowActionResult,
  ): Promise<void> {
    const run = await this.runs.findOne({ where: { id: runId } });
    if (!run) return;
    const others = (run.results ?? []).filter((r) => r.index !== result.index);
    run.results = [...others, result].sort((a, b) => a.index - b.index);
    await this.runs.save(run);
  }

  /** Finalize once every DISTINCT action index has a terminal result. */
  async finalizeRun(runId: string, totalActions: number): Promise<void> {
    const run = await this.runs.findOne({ where: { id: runId } });
    if (!run) return;
    const results = run.results ?? [];
    const distinct = new Set(results.map((r) => r.index));
    if (distinct.size < totalActions) return; // not all actions reported yet
    const anyFailed = results.some((r) => r.status === 'FAILED');
    run.status = anyFailed
      ? WORKFLOW_RUN_STATUS.FAILED
      : WORKFLOW_RUN_STATUS.COMPLETED;
    run.completed_at = new Date();
    await this.runs.save(run);
  }

  async listRuns(tenantId: string, workflowId: string, page = 1, limit = 20) {
    await this.findOne(tenantId, workflowId); // tenant ownership check
    const [data, total] = await this.runs.findAndCount({
      where: { tenant: { id: tenantId }, workflow: { id: workflowId } },
      order: { created_at: 'DESC' },
      skip: (page - 1) * limit,
      take: limit,
    });
    return { data, total, page, limit };
  }

  /** Tenant-scoped single run fetch (ownership enforced via the run's own tenant relation). */
  async getOwnedRun(tenantId: string, runId: string): Promise<WorkflowRun> {
    const run = await this.runs.findOne({
      where: { id: runId, tenant: { id: tenantId } },
    });
    if (!run)
      throw new AppError(ErrorCode.NOT_FOUND, {
        message: 'Workflow run not found',
      });
    return run;
  }

  /** The action indices whose last recorded outcome was FAILED (candidates for retry). */
  failedActionIndices(run: WorkflowRun): number[] {
    return (run.results ?? [])
      .filter((r) => r.status === 'FAILED')
      .map((r) => r.index);
  }

  /** Reopens a run for retry (RUNNING) — the caller re-enqueues the failed action indices. */
  async reopenForRetry(runId: string): Promise<void> {
    await this.runs.update(
      { id: runId },
      { status: WORKFLOW_RUN_STATUS.RUNNING, completed_at: undefined },
    );
  }

  /**
   * Evaluate ALL conditions against the run context (AND). No conditions = pass.
   * Pure + side-effect-free so it is trivially testable.
   */
  evaluateConditions(
    conditions: WorkflowConditionSpec[] | undefined,
    context: Record<string, unknown>,
  ): boolean {
    if (!conditions || conditions.length === 0) return true;
    return conditions.every((c) => this.matchOne(c, context));
  }

  private matchOne(
    cond: WorkflowConditionSpec,
    context: Record<string, unknown>,
  ): boolean {
    const actual = context?.[cond.field];
    const expected = cond.value;
    switch (cond.operator) {
      case WORKFLOW_OPERATOR.EQ:
        return actual === expected;
      case WORKFLOW_OPERATOR.NEQ:
        return actual !== expected;
      case WORKFLOW_OPERATOR.GT:
        return this.num(actual) > this.num(expected);
      case WORKFLOW_OPERATOR.GTE:
        return this.num(actual) >= this.num(expected);
      case WORKFLOW_OPERATOR.LT:
        return this.num(actual) < this.num(expected);
      case WORKFLOW_OPERATOR.LTE:
        return this.num(actual) <= this.num(expected);
      case WORKFLOW_OPERATOR.IN:
        return Array.isArray(expected) && expected.includes(actual);
      case WORKFLOW_OPERATOR.CONTAINS:
        return (
          typeof actual === 'string' &&
          typeof expected === 'string' &&
          actual.includes(expected)
        );
      case WORKFLOW_OPERATOR.EXISTS:
        return actual !== undefined && actual !== null;
      default:
        return false;
    }
  }

  private num(v: unknown): number {
    const x = Number(v);
    return Number.isFinite(x) ? x : NaN;
  }
}
