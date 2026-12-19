/**
 * OPERATIONAL diagnosis (READ-ONLY): where did one clinic's AI tokens come from?
 *
 *   npm run ai:diagnose-usage -- <tenantId> [fromIso] [toIso]
 *   node dist/scripts/diagnose-ai-usage.js <tenantId> [fromIso] [toIso]   (built image)
 *
 * `from`/`to` are UTC instants (default: the last 7 days). OpenAI's usage
 * dashboard and Usage API bucket by UTC day, so compare like with like: the same
 * UTC days, the same OpenAI project (see `providerProjects` below) and the same
 * kind of usage (chat completions and embeddings are listed separately there).
 *
 * Built for the 2026-12-18 report "one clinic shows ~2M tokens in a week while
 * the whole OpenAI account shows ~2M over several months". It prints:
 *  - exactly what the Clinic AI page shows (the "Total tokens" tile is ALL-TIME
 *    when no range is picked, next to the monthly plan tile);
 *  - the window split by owner, category, kind, model, region, estimated vs
 *    provider-reported, and by UTC day;
 *  - the prompt size of a chat round, the rounds per turn and the largest
 *    conversations (how one message becomes many provider calls);
 *  - signs of double counting (identical rows recorded seconds apart);
 *  - the other stores (plan meter, ai_usage_logs, ai_execution_metrics) for the
 *    same window, so a figure read from any of them can be placed.
 *
 * Every token figure uses the SAME SQL fragments the screens use
 * (`ai-usage-ledger.ts`), never a copy. Runs inside a READ ONLY transaction and
 * writes nothing. Prints ids and numbers only: no message content, no names of
 * people, no phone or identity numbers.
 */
import 'dotenv/config';
import { DataSource, QueryRunner } from 'typeorm';

import { databaseSslOptions } from '../src/config/database-ssl';
import {
  LEDGER_CATEGORY_SQL,
  LEDGER_CLINIC_SQL,
  LEDGER_TOKENS_SQL,
  LEDGER_TURN_SQL,
  planPeriodWindow,
} from '../src/modules/ai/cost/ai-usage-ledger';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DAY_MS = 86_400_000;

type Row = Record<string, unknown>;

/** Numbers come back from pg as strings for bigint/numeric; make the report readable. */
function normalize(rows: Row[]): Row[] {
  return rows.map((r) => {
    const out: Row = {};
    for (const [k, v] of Object.entries(r)) {
      out[k] =
        typeof v === 'string' && /^-?\d+(\.\d+)?$/.test(v) ? Number(v) : v;
    }
    return out;
  });
}

export function parseWindow(
  fromArg: string | undefined,
  toArg: string | undefined,
  now = new Date(),
): { from: Date; to: Date } {
  const to = toArg ? new Date(toArg) : now;
  const from = fromArg
    ? new Date(fromArg)
    : new Date(to.getTime() - 7 * DAY_MS);
  if (Number.isNaN(from.getTime()) || Number.isNaN(to.getTime())) {
    throw new Error(
      'from/to must be ISO-8601 instants, e.g. 2026-12-11T00:00:00Z',
    );
  }
  if (from >= to) throw new Error('from must be before to');
  return { from, to };
}

/** The report's queries, by section. `$1` tenant, `$2` from, `$3` to. */
export const DIAGNOSIS_SQL: Record<string, string> = {
  // What the Clinic AI page's tiles read (`AiAnalyticsService.usage`, no range).
  clinicPageAllTime: `
    SELECT COALESCE(SUM(${LEDGER_TOKENS_SQL}),0)::bigint AS total_tokens,
           COUNT(*) FILTER (WHERE ${LEDGER_TURN_SQL})::bigint AS total_requests,
           MIN(created_at) AS first_row_at, MAX(created_at) AS last_row_at
      FROM ai_cost_entries WHERE tenant_id = $1 AND ${LEDGER_CLINIC_SQL}`,

  windowByOwnerCategory: `
    SELECT cost_owner, ${LEDGER_CATEGORY_SQL} AS category,
           COALESCE(SUM(${LEDGER_TOKENS_SQL}),0)::bigint AS tokens,
           COALESCE(SUM(input_tokens),0)::bigint AS input,
           COALESCE(SUM(cached_input_tokens),0)::bigint AS cached_input,
           COALESCE(SUM(output_tokens),0)::bigint AS output,
           COALESCE(SUM(embedding_tokens),0)::bigint AS embedding,
           COUNT(*)::bigint AS rows,
           COUNT(*) FILTER (WHERE ${LEDGER_TURN_SQL})::bigint AS turns
      FROM ai_cost_entries
     WHERE tenant_id = $1 AND created_at >= $2 AND created_at < $3
     GROUP BY 1, 2 ORDER BY 3 DESC`,

  windowByKindModel: `
    SELECT cost_owner, request_kind, provider, model, execution_mode,
           region IS NOT NULL AS dedicated_region,
           usage_estimated, success, error_code,
           COALESCE(SUM(${LEDGER_TOKENS_SQL}),0)::bigint AS tokens,
           COUNT(*)::bigint AS rows
      FROM ai_cost_entries
     WHERE tenant_id = $1 AND created_at >= $2 AND created_at < $3
     GROUP BY 1,2,3,4,5,6,7,8,9 ORDER BY tokens DESC`,

  // Compare row by row with the OpenAI Usage API's daily buckets (UTC).
  windowByUtcDay: `
    SELECT to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS utc_day,
           request_kind, model, cost_owner,
           COALESCE(SUM(input_tokens),0)::bigint AS input,
           COALESCE(SUM(cached_input_tokens),0)::bigint AS cached_input,
           COALESCE(SUM(output_tokens),0)::bigint AS output,
           COALESCE(SUM(embedding_tokens),0)::bigint AS embedding,
           COUNT(*) FILTER (WHERE success AND NOT usage_estimated)::bigint AS provider_requests,
           COUNT(*) FILTER (WHERE usage_estimated)::bigint AS estimated_rows
      FROM ai_cost_entries
     WHERE tenant_id = $1 AND created_at >= $2 AND created_at < $3
     GROUP BY 1,2,3,4 ORDER BY 1,2,3,4`,

  // How big one provider round is, by its position in the tool loop.
  chatRoundSize: `
    SELECT cost_owner, tool_loop_index,
           COUNT(*)::bigint AS rounds,
           ROUND(AVG(input_tokens))::bigint AS avg_input,
           MAX(input_tokens)::bigint AS max_input,
           ROUND(AVG(cached_input_tokens))::bigint AS avg_cached_input,
           ROUND(AVG(output_tokens))::bigint AS avg_output
      FROM ai_cost_entries
     WHERE tenant_id = $1 AND created_at >= $2 AND created_at < $3
       AND request_kind = 'CHAT' AND success AND NOT usage_estimated
     GROUP BY 1, 2 ORDER BY 1, 2`,

  // Rounds per turn: a turn is one patient message; each round re-sends the prompt.
  roundsPerTurn: `
    SELECT cost_owner, rounds, COUNT(*)::bigint AS turns,
           COALESCE(SUM(tokens),0)::bigint AS tokens
      FROM (
        SELECT cost_owner, split_part(idempotency_key, ':chat:', 1) AS turn_key,
               COUNT(*) AS rounds, SUM(${LEDGER_TOKENS_SQL}) AS tokens
          FROM ai_cost_entries
         WHERE tenant_id = $1 AND created_at >= $2 AND created_at < $3
           AND request_kind = 'CHAT' AND success AND idempotency_key LIKE '%:chat:%'
         GROUP BY 1, 2
      ) t
     GROUP BY 1, 2 ORDER BY 1, 2`,

  topConversations: `
    SELECT ai_conversation_id, cost_owner, ${LEDGER_CATEGORY_SQL} AS category,
           COALESCE(SUM(${LEDGER_TOKENS_SQL}),0)::bigint AS tokens,
           COUNT(*) FILTER (WHERE ${LEDGER_TURN_SQL})::bigint AS turns,
           COUNT(*) FILTER (WHERE request_kind = 'CHAT')::bigint AS chat_rounds,
           MIN(created_at) AS first_at, MAX(created_at) AS last_at
      FROM ai_cost_entries
     WHERE tenant_id = $1 AND created_at >= $2 AND created_at < $3
     GROUP BY 1, 2, 3 ORDER BY 4 DESC LIMIT 15`,

  embeddingByFeature: `
    SELECT cost_owner, feature, channel,
           COALESCE(SUM(embedding_tokens),0)::bigint AS embedding_tokens,
           COUNT(*)::bigint AS calls,
           COUNT(*) FILTER (WHERE cache_hit)::bigint AS full_cache_hits
      FROM ai_cost_entries
     WHERE tenant_id = $1 AND created_at >= $2 AND created_at < $3
       AND request_kind = 'EMBEDDING'
     GROUP BY 1, 2, 3 ORDER BY 4 DESC`,

  // Two rows with identical usage on the same conversation within 10 s are
  // almost certainly one provider call recorded twice (a real second call
  // practically never reports the same prompt AND completion counts).
  suspectedDuplicates: `
    SELECT a.id AS row_a, b.id AS row_b, a.ai_conversation_id, a.request_kind,
           a.model, a.input_tokens, a.output_tokens, a.embedding_tokens,
           a.idempotency_key AS key_a, b.idempotency_key AS key_b,
           EXTRACT(EPOCH FROM (b.created_at - a.created_at))::numeric(8,2) AS seconds_apart
      FROM ai_cost_entries a
      JOIN ai_cost_entries b
        ON b.tenant_id = a.tenant_id
       AND b.id <> a.id
       AND b.created_at >= a.created_at
       AND b.created_at < a.created_at + interval '10 seconds'
       AND b.request_kind = a.request_kind
       AND b.model = a.model
       AND COALESCE(b.ai_conversation_id::text,'') = COALESCE(a.ai_conversation_id::text,'')
       AND b.input_tokens = a.input_tokens
       AND b.output_tokens = a.output_tokens
       AND b.embedding_tokens = a.embedding_tokens
       AND (a.input_tokens + a.output_tokens + a.embedding_tokens) > 0
       AND a.id < b.id
     WHERE a.tenant_id = $1 AND a.created_at >= $2 AND a.created_at < $3
     ORDER BY a.created_at LIMIT 50`,

  // The other stores, for the same tenant and window.
  executionMetrics: `
    SELECT cost_owner, success,
           COALESCE(SUM(prompt_tokens),0)::bigint AS prompt_tokens,
           COALESCE(SUM(completion_tokens),0)::bigint AS completion_tokens,
           COALESCE(SUM(total_tokens),0)::bigint AS total_tokens,
           COUNT(*)::bigint AS turns
      FROM ai_execution_metrics
     WHERE "tenantId" = $1 AND created_at >= $2 AND created_at < $3
     GROUP BY 1, 2`,

  usageLogsByMonth: `
    SELECT period_month, COALESCE(SUM(total_tokens),0)::bigint AS total_tokens,
           COALESCE(SUM(total_requests),0)::bigint AS total_requests
      FROM ai_usage_logs WHERE "tenantId" = $1
     GROUP BY 1 ORDER BY 1 DESC LIMIT 6`,

  assistantMessageTokens: `
    SELECT COALESCE(SUM(tokens_used),0)::bigint AS completion_tokens_all_time
      FROM ai_messages WHERE "tenantId" = $1`,
};

/** Plan meter vs ledger for the meter's own (UTC) month. `$1` tenant, `$2` month, `$3`/`$4` window. */
const METER_SQL = `
  SELECT (SELECT COALESCE(SUM(ai_tokens_used),0)::bigint FROM subscription_usage
            WHERE tenant_id::text = $1::text AND period_month = $2) AS plan_meter_tokens,
         (SELECT COALESCE(SUM(${LEDGER_TOKENS_SQL}),0)::bigint FROM ai_cost_entries
            WHERE tenant_id = $1 AND ${LEDGER_CLINIC_SQL}
              AND created_at >= $3 AND created_at < $4) AS ledger_clinic_tokens,
         (SELECT COUNT(*)::bigint FROM ai_quota_reservations
            WHERE tenant_id::text = $1::text AND settled_at IS NULL) AS unsettled_reservations`;

async function safeQuery(
  q: QueryRunner,
  sql: string,
  params: unknown[],
): Promise<Row[] | { error: string }> {
  // A missing column/table on an older schema must not hide the other sections.
  await q.query('SAVEPOINT section');
  try {
    const rows = normalize((await q.query(sql, params)) as Row[]);
    await q.query('RELEASE SAVEPOINT section');
    return rows;
  } catch (e) {
    await q.query('ROLLBACK TO SAVEPOINT section');
    return { error: (e as Error).message };
  }
}

async function diagnose(
  q: QueryRunner,
  tenantId: string,
  from: Date,
  to: Date,
): Promise<Row> {
  const [tenant] = (await q.query(
    `SELECT id, slug, created_at FROM tenants WHERE id = $1`,
    [tenantId],
  )) as Row[];
  if (!tenant) throw new Error(`No tenant ${tenantId}`);
  const report: Row = {
    tenant,
    window: { fromUtc: from.toISOString(), toUtc: to.toISOString() },
  };
  for (const [section, sql] of Object.entries(DIAGNOSIS_SQL)) {
    report[section] = await safeQuery(
      q,
      sql,
      [tenantId, from, to].slice(0, sql.includes('$3') ? 3 : 1),
    );
  }
  const month = planPeriodWindow();
  report.planMonth = {
    periodMonth: month.periodMonth,
    ...((
      (await safeQuery(q, METER_SQL, [
        tenantId,
        month.periodMonth,
        month.start,
        month.end,
      ])) as Row[]
    )[0] ?? {}),
  };
  return report;
}

async function main(): Promise<void> {
  const [tenantId, fromArg, toArg] = process.argv.slice(2);
  if (!tenantId || !UUID.test(tenantId)) {
    throw new Error('Usage: diagnose-ai-usage <tenantId> [fromIso] [toIso]');
  }
  const { from, to } = parseWindow(fromArg, toArg);
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error('DATABASE_URL is not set');
  const ds = new DataSource({
    type: 'postgres',
    url,
    ssl: databaseSslOptions(process.env),
  });
  await ds.initialize();
  const q = ds.createQueryRunner();
  try {
    await q.connect();
    await q.startTransaction();
    await q.query('SET TRANSACTION READ ONLY');
    const report = await diagnose(q, tenantId, from, to);
    await q.rollbackTransaction();
    console.log(JSON.stringify(report, null, 2));
  } finally {
    await q.release();
    await ds.destroy();
  }
}

if (require.main === module) {
  main().catch((e) => {
    console.error(e);
    process.exit(1);
  });
}
