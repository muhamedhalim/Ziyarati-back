import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, Repository } from 'typeorm';
import * as os from 'node:os';

import { ApiLog } from '../../entities/System/ApiLog';
import { WebhookLog } from '../../entities/System/WebhookLog';
import { QueueService } from '../../queue/queue.service';
import { StorageService } from '../storage/storage.service';
import { AnalyticsCacheService, CACHE_NS } from '../analytics/analytics-cache.service';
import { PLATFORM_DAY_START_SQL } from '../scheduling/timezone.util';
import { DEFAULT_GRAPH_API_VERSION } from '../whatsapp/meta/graph-api-version';

/**
 * `AnalyticsCacheService.wrap` is per-TENANT by design (the tenant id is
 * baked into every key). This payload has no tenant — it is one platform-
 * global snapshot for every super-admin — so it is cached under this fixed
 * pseudo-tenant id, paired with the dedicated `CACHE_NS.PLATFORM` namespace
 * (never `DASHBOARD`/`DAILY`/`STAFF`) so it can never collide with, or be
 * invalidated by, a real tenant's cache traffic.
 */
const PLATFORM_CACHE_SCOPE = 'platform';

const n = (v: unknown): number => {
  const x = Number(v);
  return Number.isFinite(x) ? x : 0;
};
const mb = (bytes: number): number => Math.round((bytes / 1024 / 1024) * 10) / 10;

/** "Recent" for failed jobs — anything older is retained history (see `source()`). */
const RECENT_FAILURE_WINDOW_HOURS = 24;

/** Worker-liveness heartbeat written by the refunds reaper (reused as a proxy). */
const WORKER_HEARTBEAT_KEY = 'payments:reaper:heartbeat';

type ServiceStatus = 'configured' | 'not_configured';
type Health = 'up' | 'down' | 'degraded' | 'unknown';
type AlertLevel = 'critical' | 'warning' | 'healthy';

/**
 * Read-only platform monitoring aggregator for super-admins. Composes existing
 * infrastructure primitives — `QueueService` (Redis/BullMQ), the SQL logs
 * (`api_logs`, `webhook_logs`), `StorageService` (S3), and process/OS metrics —
 * into one dashboard snapshot. It introduces NO new health checks and never
 * mutates state.
 */
@Injectable()
export class MonitoringService {
  private readonly logger = new Logger(MonitoringService.name);

  constructor(
    @InjectRepository(ApiLog) private readonly apiLogs: Repository<ApiLog>,
    @InjectRepository(WebhookLog) private readonly webhookLogs: Repository<WebhookLog>,
    private readonly dataSource: DataSource,
    private readonly queues: QueueService,
    private readonly config: ConfigService,
    private readonly storage: StorageService,
    private readonly cache: AnalyticsCacheService,
  ) {}

  /**
   * ~10 raw SQL statements (system health + traffic + webhooks +
   * infrastructure) per open tab, on a client that polls every 15s (POLL-001)
   * — this collapsed that to one compute per 10s shared across every open
   * tab. `bypassCache` mirrors `PlatformDashboardService.snapshot`'s explicit
   * `Cache-Control: no-cache` escape hatch (`PlatformMonitoringController`),
   * so Refresh always re-runs the aggregation instead of re-serving a value
   * the operator just asked to replace.
   */
  async overview(options?: { bypassCache?: boolean }) {
    if (options?.bypassCache) return this.computeOverview();
    return this.cache.wrap(
      PLATFORM_CACHE_SCOPE,
      CACHE_NS.PLATFORM,
      'overview',
      () => this.computeOverview(),
    );
  }

  private async computeOverview() {
    const [system, traffic, webhooks, queueList, recentFailed, outbox] = await Promise.all([
      this.systemHealth(),
      this.traffic(),
      this.webhooks(),
      this.queues.queueCounts().catch(() => ({})),
      this.recentFailedCounts(),
      this.outboxHealth(),
    ]);

    const queueRows = Object.entries(queueList).map(([name, c]) => ({
      name,
      waiting: n(c.waiting),
      active: n(c.active),
      delayed: n(c.delayed),
      completed: n(c.completed),
      failed: n(c.failed),
      // null = the recent-window read failed; never guessed as 0.
      failedRecent: recentFailed ? n(recentFailed[name]) : null,
    }));
    const activeJobs = queueRows.reduce((s, q) => s + q.active, 0);
    const failedJobs = queueRows.reduce((s, q) => s + q.failed, 0);
    const recentFailedJobs = recentFailed
      ? queueRows.reduce((s, q) => s + (q.failedRecent ?? 0), 0)
      : null;

    const infrastructure = await this.infrastructure();
    const externalServices = this.externalServices();
    const alerts = this.alerts({ system, failedJobs, recentFailedJobs, traffic, webhooks, outbox });

    return {
      system: { ...system, activeJobs, failedJobs, recentFailedJobs },
      traffic,
      infrastructure,
      externalServices,
      queues: queueRows,
      outbox,
      webhooks,
      alerts,
      source: this.source(),
      collectedAt: new Date().toISOString(),
    };
  }

  /**
   * Light health probe for the Platform Control Center's status strip.
   *
   * `overview()` above is deliberately NOT reused for that: it aggregates over
   * the whole `api_logs` table with no WHERE clause, then does a 24-hour
   * `GROUP BY endpoint, method`, then sums verification-document bytes — the
   * heaviest read in the console. Putting it behind the landing page would make
   * the front door the slowest screen in the product.
   *
   * This returns only what a red/amber/green strip can actually show, from
   * primitives that are already cheap: a `SELECT 1`, a Redis `PING`, the BullMQ
   * job counts, and one indexed count over `webhook_logs` (bounded by
   * `IX_webhook_logs_created`). No traffic scan, no storage rollup, no
   * slow-endpoint ranking — those stay on `/platform/monitoring`, which is where
   * an operator goes when the strip tells them to look.
   *
   * @param webhookSince lower bound for the webhook failure count (UTC).
   */
  async healthSnapshot(webhookSince: Date) {
    const [system, queueList, webhookFailures] = await Promise.all([
      this.systemHealth(),
      this.queues.queueCounts().catch(() => ({})),
      this.recentWebhookFailures(webhookSince).catch(() => 0),
    ]);

    let queueBacklog = 0;
    let failedJobs = 0;
    for (const c of Object.values(queueList)) {
      queueBacklog += n(c.waiting) + n(c.active) + n(c.delayed);
      failedJobs += n(c.failed);
    }

    return {
      database: system.database.status,
      redis: system.redis.status,
      workers: system.workers.status,
      workerHeartbeatAgeSeconds: system.workers.heartbeatAgeSeconds,
      queueBacklog,
      failedJobs,
      webhookFailures,
    };
  }

  /**
   * Jobs failed within the last {@link RECENT_FAILURE_WINDOW_HOURS} hours, per
   * queue. `failed` alone is the whole retained failed set (7 days), so a
   * failure that stopped happening days ago still reads as a live problem;
   * this window is what tells the two apart. Null when the read fails.
   */
  private async recentFailedCounts(): Promise<Record<string, number> | null> {
    try {
      return await this.queues.failedSinceCounts(
        Date.now() - RECENT_FAILURE_WINDOW_HOURS * 3_600_000,
      );
    } catch (err) {
      this.logger.warn(`Recent failed-job count failed: ${(err as Error)?.message}`);
      return null;
    }
  }

  /**
   * Transactional-outbox backlog (CR-09). FAILED rows are queued work - payment outcomes,
   * reminders, webhooks - that exhausted its retries and was parked; nothing else surfaces them.
   * Null when the read fails; never guessed as 0.
   */
  private async outboxHealth(): Promise<{
    failed: number;
    pending: number;
    oldestPendingSeconds: number | null;
  } | null> {
    try {
      const [row] = await this.dataSource.query(
        `SELECT COUNT(*) FILTER (WHERE status = 'FAILED')::int AS failed,
                COUNT(*) FILTER (WHERE status IN ('PENDING','PUBLISHING'))::int AS pending,
                EXTRACT(EPOCH FROM (now() - MIN(created_at) FILTER (WHERE status = 'PENDING')))::int AS oldest_pending_seconds
           FROM outbox_jobs
          WHERE status IN ('PENDING','PUBLISHING','FAILED')`,
      );
      return {
        failed: n(row?.failed),
        pending: n(row?.pending),
        oldestPendingSeconds:
          row?.oldest_pending_seconds == null ? null : n(row.oldest_pending_seconds),
      };
    } catch (err) {
      this.logger.warn(`Outbox health read failed: ${(err as Error)?.message}`);
      return null;
    }
  }

  /**
   * Put parked (FAILED) outbox rows back in the queue with a fresh attempt budget. Only meaningful
   * once the cause of the failures is fixed. Bounded per call so a large backlog is released in
   * steps rather than all at once.
   */
  async redriveFailedOutbox(limit = 500): Promise<{ redriven: number }> {
    const bounded = Math.min(Math.max(Math.floor(limit), 1), 5000);
    const result = (await this.dataSource.query(
      `UPDATE outbox_jobs
          SET status = 'PENDING', publish_attempts = 0, next_attempt_at = NULL, claimed_at = NULL
        WHERE id IN (
          SELECT id FROM outbox_jobs WHERE status = 'FAILED' ORDER BY created_at ASC LIMIT $1
        )
    RETURNING id`,
      [bounded],
    )) as unknown;
    // TypeORM's raw query() on an UPDATE ... RETURNING resolves to [rows, affectedCount].
    const rows = Array.isArray(result) && Array.isArray(result[0]) ? result[0] : result;
    const redriven = Array.isArray(rows) ? rows.length : 0;
    this.logger.warn(`Outbox re-drive: ${redriven} FAILED row(s) returned to PENDING`);
    return { redriven };
  }

  /** Failed webhook deliveries since `since` — indexed on `created_at`. */
  private async recentWebhookFailures(since: Date): Promise<number> {
    const [row] = await this.dataSource.query(
      `SELECT COUNT(*)::int AS c FROM webhook_logs
        WHERE created_at >= $1 AND status ~* 'fail|error'`,
      [since],
    );
    return n(row?.c);
  }

  // ── System health (reuses QueueService + a DB ping) ─────────────────────
  private async systemHealth() {
    let db: { status: Health; latencyMs: number | null } = { status: 'unknown', latencyMs: null };
    const t0 = Date.now();
    try {
      await this.dataSource.query('SELECT 1');
      db = { status: 'up', latencyMs: Date.now() - t0 };
    } catch (err) {
      this.logger.error(`DB ping failed: ${(err as Error)?.message}`);
      db = { status: 'down', latencyMs: null };
    }

    let redis: { status: Health; latencyMs: number | null } = { status: 'unknown', latencyMs: null };
    try {
      redis = { status: 'up', latencyMs: await this.queues.redisPing() };
    } catch {
      redis = { status: 'down', latencyMs: null };
    }

    // Worker liveness via the shared reaper heartbeat (age in seconds).
    let workers: { status: Health; heartbeatAgeSeconds: number | null } = {
      status: 'unknown',
      heartbeatAgeSeconds: null,
    };
    try {
      const hb = await this.queues.kvGet(WORKER_HEARTBEAT_KEY);
      if (hb) {
        const parsed = JSON.parse(hb) as { at: string };
        const age = Math.round((Date.now() - new Date(parsed.at).getTime()) / 1000);
        workers = { status: age < 3600 ? 'up' : 'degraded', heartbeatAgeSeconds: age };
      }
    } catch {
      /* heartbeat absent → unknown */
    }

    return {
      api: { status: 'up' as Health },
      database: db,
      redis,
      bullmq: { status: (redis.status === 'up' ? 'up' : 'down') as Health },
      workers,
    };
  }

  // ── Traffic (api_logs) ──────────────────────────────────────────────────
  private async traffic() {
    const [row] = await this.dataSource.query(`
      SELECT
        COUNT(*) FILTER (WHERE created_at >= now() - interval '1 hour')::int AS last_hour,
        COUNT(*) FILTER (WHERE created_at >= ${PLATFORM_DAY_START_SQL})::int AS today,
        COALESCE(AVG(response_time_ms) FILTER (WHERE created_at >= now() - interval '1 hour'), 0) AS avg_ms,
        COALESCE(
          100.0 * COUNT(*) FILTER (WHERE status_code >= 500 AND created_at >= now() - interval '1 hour')
          / NULLIF(COUNT(*) FILTER (WHERE created_at >= now() - interval '1 hour'), 0), 0
        ) AS error_rate
      FROM api_logs
    `);
    const slow = await this.dataSource.query(`
      SELECT endpoint, method, ROUND(AVG(response_time_ms))::int AS avg_ms, COUNT(*)::int AS count
      FROM api_logs
      WHERE created_at >= now() - interval '24 hours' AND response_time_ms IS NOT NULL AND endpoint IS NOT NULL
      GROUP BY endpoint, method
      ORDER BY avg_ms DESC
      LIMIT 8
    `);
    return {
      requestsLastHour: n(row.last_hour),
      requestsToday: n(row.today),
      avgResponseTimeMs: Math.round(n(row.avg_ms)),
      errorRatePct: Math.round(n(row.error_rate) * 100) / 100,
      slowEndpoints: slow.map((s: Record<string, unknown>) => ({
        endpoint: s.endpoint as string,
        method: (s.method as string) ?? null,
        avgMs: n(s.avg_ms),
        count: n(s.count),
      })),
    };
  }

  // ── Webhooks (webhook_logs) ─────────────────────────────────────────────
  private async webhooks() {
    const byStatus = await this.dataSource.query(
      `SELECT COALESCE(status, 'unknown') AS status, COUNT(*)::int AS count FROM webhook_logs GROUP BY status`,
    );
    const isFail = (s: string) => /fail|error/i.test(s);
    const isOk = (s: string) => /success|ok|process|deliver/i.test(s);
    let success = 0;
    let failed = 0;
    for (const r of byStatus) {
      if (isFail(r.status)) failed += n(r.count);
      else if (isOk(r.status)) success += n(r.count);
    }
    const [last] = await this.dataSource.query(`
      SELECT
        MAX(created_at) FILTER (WHERE status ~* 'success|ok|process|deliver') AS last_success,
        MAX(created_at) FILTER (WHERE status ~* 'fail|error') AS last_failure,
        COUNT(*)::int AS total
      FROM webhook_logs
    `);
    return {
      total: n(last.total),
      success,
      failed,
      lastSuccessAt: last.last_success ? new Date(last.last_success).toISOString() : null,
      lastFailureAt: last.last_failure ? new Date(last.last_failure).toISOString() : null,
      byStatus: byStatus.map((r: Record<string, unknown>) => ({
        status: r.status as string,
        count: n(r.count),
      })),
    };
  }

  // ── Infrastructure (process + OS + storage proxy) ───────────────────────
  private async infrastructure() {
    const mem = process.memoryUsage();
    const totalMem = os.totalmem();
    const freeMem = os.freemem();

    let storage: {
      s3Configured: boolean;
      verificationDocs: number;
      verificationBytes: number;
    } = { s3Configured: this.storage.isConfigured(), verificationDocs: 0, verificationBytes: 0 };
    try {
      const [s] = await this.dataSource.query(
        `SELECT COUNT(*)::int AS docs, COALESCE(SUM(size_bytes),0)::bigint AS bytes
           FROM tenant_verification_documents WHERE storage_key IS NOT NULL`,
      );
      storage = { ...storage, verificationDocs: n(s.docs), verificationBytes: n(s.bytes) };
    } catch {
      /* ignore */
    }

    return {
      memory: {
        rssMb: mb(mem.rss),
        heapUsedMb: mb(mem.heapUsed),
        heapTotalMb: mb(mem.heapTotal),
        systemTotalMb: mb(totalMem),
        systemUsedPct: Math.round((1 - freeMem / totalMem) * 1000) / 10,
      },
      cpu: { loadAvg1: Math.round(os.loadavg()[0] * 100) / 100, cores: os.cpus().length },
      uptimeSeconds: Math.round(process.uptime()),
      // Disk usage is intentionally omitted (no cross-platform primitive without
      // extra deps). Object storage is reported via the S3 verification-doc proxy.
      storage,
    };
  }

  // ── External services (config presence, not live probes) ────────────────
  private externalServices(): { name: string; status: ServiceStatus; detail: string }[] {
    const has = (k: string) => !!this.config.get<string>(k);
    return [
      {
        name: 'WhatsApp (Meta Tech Provider)',
        // Checks the platform META APP, which is all that is configurable here:
        // clinics connect their own WABA/number/token via Embedded Signup, and
        // those live on whatsapp_accounts, not in env. (This previously probed
        // WHATSAPP_ACCESS_TOKEN / WHATSAPP_PHONE_NUMBER_ID — the shared-number
        // vars removed with the PLATFORM_ENV fallback — so it always reported
        // "not_configured" regardless of the real state.)
        status:
          has('META_APP_ID') && (has('META_APP_SECRET') || has('WHATSAPP_APP_SECRET'))
            ? 'configured'
            : 'not_configured',
        detail: 'Platform Meta App (tenants connect their own WABA via Embedded Signup)',
      },
      { name: 'AI (OpenAI)', status: has('OPENAI_API_KEY') ? 'configured' : 'not_configured', detail: 'Chat + embeddings' },
      { name: 'Payment Gateway (Tap)', status: has('TAP_LIVE_SECRET_KEY') || has('TAP_TEST_SECRET_KEY') ? 'configured' : 'not_configured', detail: 'Card charges + webhooks' },
      { name: 'Object Storage (S3)', status: this.storage.isConfigured() ? 'configured' : 'not_configured', detail: 'Verification documents' },
      this.emailProviderStatus(has),
    ];
  }

  /**
   * Amazon SES is the only email provider. It authenticates through the ECS
   * task role (no API key), so "configured" means a region is set — a local
   * configuration fact, not proof that the identity is verified or sending
   * is permitted.
   */
  private emailProviderStatus(has: (k: string) => boolean): {
    name: string;
    status: ServiceStatus;
    detail: string;
  } {
    return {
      name: 'Email Provider (SES)',
      status: has('SES_REGION') || has('AWS_REGION') ? 'configured' : 'not_configured',
      // Configuration only: SES credentials (task role), the verified identity
      // and production-access state are NOT probed here.
      detail: 'Amazon SES region configured (IAM task role; identity/credentials not probed)',
    };
  }

  /**
   * Where THIS snapshot's numbers come from, so an operator can tell a stale or
   * wrong-environment reading from a real one. The queue counts, Redis ping and
   * worker heartbeat all come from the Redis this API process is connected to;
   * the host is exposed WITHOUT credentials, port or path (super-admin only).
   */
  private source() {
    const get = (k: string) => this.config.get<string>(k)?.trim() || null;
    let redisHost: string | null = null;
    try {
      const url = get('REDIS_URL');
      redisHost = url ? new URL(url).hostname : null;
    } catch {
      redisHost = null;
    }
    return {
      environment: get('NODE_ENV'),
      deployedOn: process.env.ECS_CONTAINER_METADATA_URI_V4 ? 'aws-ecs' : 'unknown',
      awsRegion: get('AWS_REGION'),
      redisHost,
      queuePrefix: get('QUEUE_ENV_PREFIX'),
      // BullMQ keeps failed jobs for 7 days (defaultJobOptions.removeOnFail), so
      // `failedJobs` is a rolling 7-day total, not "jobs failing right now".
      failedJobRetentionDays: 7,
      // Window behind `system.recentFailedJobs` / each queue's `failedRecent`.
      recentFailureWindowHours: RECENT_FAILURE_WINDOW_HOURS,
    };
  }

  // ── WhatsApp / Meta readiness (dev + admin diagnostics) ─────────────────
  /**
   * Per-value configured/missing breakdown for the platform Meta App, plus
   * Redis and worker health (reused from `systemHealth`). Deliberately does
   * NOT read via `MetaConfig` — that class is scoped to the WhatsApp module
   * and pulling it in here would wire a cross-module dependency for what is
   * just a handful of `ConfigService.get` presence checks; the trimming logic
   * is mirrored, not duplicated in spirit; MetaConfig stays the sole place
   * that decides public vs. secret and how those values are actually used.
   *
   * `webhookCallbackUrl` is derived from the request that called this
   * endpoint (protocol + host), not a new env var — this API and the webhook
   * endpoint are served by the same app, so the admin's own request tells us
   * exactly what a publicly reachable base URL looks like for them.
   */
  async whatsappReadiness(requestOrigin?: string) {
    const has = (k: string): boolean => !!this.config.get<string>(k)?.trim();

    const values = {
      appId: has('META_APP_ID'),
      embeddedSignupConfigId: has('META_EMBEDDED_SIGNUP_CONFIG_ID'),
      appSecret: has('META_APP_SECRET') || has('WHATSAPP_APP_SECRET'),
      webhookVerifyToken: has('META_WEBHOOK_VERIFY_TOKEN') || has('WHATSAPP_VERIFY_TOKEN'),
      graphApiVersion: has('META_GRAPH_API_VERSION'), // false = using the DEFAULT_GRAPH_API_VERSION (v25.0) default, not "broken"
    };

    const graphVersionInUse =
      this.config.get<string>('META_GRAPH_API_VERSION')?.trim() ||
      DEFAULT_GRAPH_API_VERSION;

    let redis: Health = 'unknown';
    try {
      await this.queues.redisPing();
      redis = 'up';
    } catch {
      redis = 'down';
    }

    let workers: Health = 'unknown';
    try {
      const hb = await this.queues.kvGet(WORKER_HEARTBEAT_KEY);
      if (hb) {
        const parsed = JSON.parse(hb) as { at: string };
        const age = Math.round((Date.now() - new Date(parsed.at).getTime()) / 1000);
        workers = age < 3600 ? 'up' : 'degraded';
      }
    } catch {
      /* heartbeat absent → unknown */
    }

    return {
      values: {
        appId: values.appId ? 'configured' : 'missing',
        embeddedSignupConfigId: values.embeddedSignupConfigId ? 'configured' : 'missing',
        appSecret: values.appSecret ? 'configured' : 'missing',
        webhookVerifyToken: values.webhookVerifyToken ? 'configured' : 'missing',
        graphApiVersion: values.graphApiVersion ? 'configured' : 'missing',
      },
      embeddedSignupReady: values.appId && values.embeddedSignupConfigId && values.appSecret,
      webhookReady: values.appSecret && values.webhookVerifyToken,
      webhookCallbackUrl: requestOrigin ? `${requestOrigin}/api/v1/whatsapp/webhooks/events` : null,
      // The Graph API version this process ACTUALLY calls (public, not a
      // secret): "configured" above only says an override exists, which hid a
      // pinned old version. `source` says whether it came from the env/secret
      // or the code default.
      graphApiVersionInUse: graphVersionInUse,
      graphApiVersionSource: values.graphApiVersion ? 'env' : 'default',
      redis,
      workers,
    };
  }

  // ── Alerts (derived) ────────────────────────────────────────────────────
  private alerts(input: {
    system: Awaited<ReturnType<MonitoringService['systemHealth']>>;
    failedJobs: number;
    recentFailedJobs: number | null;
    traffic: Awaited<ReturnType<MonitoringService['traffic']>>;
    webhooks: Awaited<ReturnType<MonitoringService['webhooks']>>;
    outbox: Awaited<ReturnType<MonitoringService['outboxHealth']>>;
  }): { level: AlertLevel; message: string }[] {
    const out: { level: AlertLevel; message: string }[] = [];
    if (input.outbox && input.outbox.failed > 0) {
      out.push({
        level: 'critical',
        message: `${input.outbox.failed} queued job(s) were parked as FAILED after exhausting retries - work that was promised (payment outcomes, reminders, webhooks) was not delivered. Fix the cause, then re-drive.`,
      });
    }
    if (input.outbox && (input.outbox.oldestPendingSeconds ?? 0) > 300) {
      out.push({
        level: 'warning',
        message: `The oldest queued job has been waiting ${input.outbox.oldestPendingSeconds}s to be published`,
      });
    }
    if (input.system.database.status === 'down') out.push({ level: 'critical', message: 'Database is unreachable' });
    if (input.system.redis.status === 'down') out.push({ level: 'critical', message: 'Redis is unreachable' });
    if (input.system.workers.status === 'degraded') {
      out.push({ level: 'warning', message: `Worker heartbeat is stale (${input.system.workers.heartbeatAgeSeconds}s)` });
    }
    if (input.system.workers.status === 'unknown') {
      out.push({ level: 'warning', message: 'No worker heartbeat detected' });
    }
    // Both stay visible; the message says whether failures are still happening
    // or are only retained history (the failed set keeps 7 days).
    if (input.recentFailedJobs != null && input.recentFailedJobs > 0) {
      out.push({
        level: 'warning',
        message: `${input.recentFailedJobs} background job(s) failed in the last ${RECENT_FAILURE_WINDOW_HOURS}h (${input.failedJobs} retained over 7 days)`,
      });
    } else if (input.failedJobs > 0) {
      out.push({
        level: 'warning',
        message:
          input.recentFailedJobs === 0
            ? `${input.failedJobs} failed background job(s) retained from the last 7 days — none in the last ${RECENT_FAILURE_WINDOW_HOURS}h`
            : `${input.failedJobs} failed background job(s)`,
      });
    }
    if (input.traffic.errorRatePct > 5) {
      out.push({ level: 'warning', message: `5xx error rate is ${input.traffic.errorRatePct}% in the last hour` });
    }
    if (input.webhooks.failed > 0) out.push({ level: 'warning', message: `${input.webhooks.failed} failed webhook(s)` });
    if (out.length === 0) out.push({ level: 'healthy', message: 'All systems operational' });
    return out;
  }
}
