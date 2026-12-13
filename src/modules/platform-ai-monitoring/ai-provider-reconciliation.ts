import type { ProviderUsageLine } from './openai-usage-report.service';

/** The ledger's side of one comparison line (provider-reported rows only). */
export interface LedgerUsageLine {
  day: string;
  kind: 'CHAT' | 'EMBEDDING';
  model: string;
  mode: 'STANDARD' | 'BATCH';
  /** CHAT: prompt tokens (cached included). EMBEDDING: embedding tokens. */
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  requests: number;
}

export type ComparisonStatus =
  | 'match'
  | 'differs'
  | 'ledger_only'
  | 'provider_only';

export interface ComparisonLine {
  day: string;
  kind: 'CHAT' | 'EMBEDDING';
  /** Model with any dated snapshot suffix removed, so aliases line up. */
  model: string;
  mode: 'STANDARD' | 'BATCH';
  ledger: {
    inputTokens: number;
    cachedInputTokens: number;
    outputTokens: number;
    requests: number;
  };
  provider: {
    inputTokens: number;
    cachedInputTokens: number;
    outputTokens: number;
    requests: number;
  };
  /** provider minus ledger. Positive: billed by the provider but not in the ledger. */
  difference: { inputTokens: number; outputTokens: number; requests: number };
  status: ComparisonStatus;
}

/** Known, countable reasons the two sides can differ, from the ledger itself. */
export interface ReconciliationFactors {
  /** The provider figures are organization-wide (no project filter). */
  providerProjectScoped: boolean;
  providerTruncated: boolean;
  /** Window end is within the provider's reporting lag (today's bucket). */
  windowIncludesToday: boolean;
  estimated: { rows: number; tokens: number };
  dedicatedDeployment: { rows: number; tokens: number };
  unknownOutcomeRows: number;
  retryUncertainRows: number;
  recoveredUnknownOutcome: number;
}

export interface ReconciliationExplanation {
  code:
    | 'PROJECT_SCOPE'
    | 'ESTIMATED_USAGE'
    | 'DEDICATED_DEPLOYMENT'
    | 'UNKNOWN_OUTCOME'
    | 'RETRY_UNCERTAIN'
    | 'PROVIDER_LAG'
    | 'PROVIDER_TRUNCATED'
    | 'UNEXPLAINED';
  /** Which way this factor moves the gap. */
  effect: 'provider_higher' | 'ledger_higher' | 'either';
  detail: string;
  rows?: number;
  tokens?: number;
}

/** `gpt-4o-mini-2024-07-18` and `gpt-4o-mini` are the same line on the dashboard. */
export function normalizeModel(model: string): string {
  return (model || 'unknown').replace(/-\d{4}-\d{2}-\d{2}$/, '');
}

const key = (l: { day: string; kind: string; model: string; mode: string }) =>
  `${l.day}|${l.kind}|${normalizeModel(l.model)}|${l.mode}`;

const zero = () => ({
  inputTokens: 0,
  cachedInputTokens: 0,
  outputTokens: 0,
  requests: 0,
});

/**
 * Line-by-line comparison of the ledger with the provider's usage report, on the
 * provider's own grain: UTC day x request kind x model x batch flag. Pure: the
 * caller supplies both sides already cut to the same project and window.
 */
export function compareUsage(
  ledger: LedgerUsageLine[],
  provider: ProviderUsageLine[],
): {
  lines: ComparisonLine[];
  totals: {
    ledger: ReturnType<typeof zero>;
    provider: ReturnType<typeof zero>;
    difference: { inputTokens: number; outputTokens: number; requests: number };
    matchingLines: number;
    differingLines: number;
  };
} {
  const map = new Map<
    string,
    {
      day: string;
      kind: 'CHAT' | 'EMBEDDING';
      model: string;
      mode: 'STANDARD' | 'BATCH';
      ledger: ReturnType<typeof zero> | null;
      provider: ReturnType<typeof zero> | null;
    }
  >();
  const add = (
    side: 'ledger' | 'provider',
    l: LedgerUsageLine | ProviderUsageLine,
  ) => {
    const k = key(l);
    const entry = map.get(k) ?? {
      day: l.day,
      kind: l.kind,
      model: normalizeModel(l.model),
      mode: l.mode,
      ledger: null,
      provider: null,
    };
    const acc = entry[side] ?? zero();
    acc.inputTokens += l.inputTokens;
    acc.cachedInputTokens += l.cachedInputTokens;
    acc.outputTokens += l.outputTokens;
    acc.requests += l.requests;
    entry[side] = acc;
    map.set(k, entry);
  };
  ledger.forEach((l) => add('ledger', l));
  provider.forEach((l) => add('provider', l));

  const totals = {
    ledger: zero(),
    provider: zero(),
    difference: { inputTokens: 0, outputTokens: 0, requests: 0 },
    matchingLines: 0,
    differingLines: 0,
  };
  const lines = [...map.values()]
    .sort((a, b) =>
      `${a.day}${a.kind}${a.model}${a.mode}`.localeCompare(
        `${b.day}${b.kind}${b.model}${b.mode}`,
      ),
    )
    .map((e): ComparisonLine => {
      const l = e.ledger ?? zero();
      const p = e.provider ?? zero();
      const difference = {
        inputTokens: p.inputTokens - l.inputTokens,
        outputTokens: p.outputTokens - l.outputTokens,
        requests: p.requests - l.requests,
      };
      const status: ComparisonStatus = !e.provider
        ? 'ledger_only'
        : !e.ledger
          ? 'provider_only'
          : difference.inputTokens === 0 && difference.outputTokens === 0
            ? 'match'
            : 'differs';
      for (const f of Object.keys(totals.ledger) as Array<keyof typeof l>) {
        totals.ledger[f] += l[f];
        totals.provider[f] += p[f];
      }
      totals.difference.inputTokens += difference.inputTokens;
      totals.difference.outputTokens += difference.outputTokens;
      totals.difference.requests += difference.requests;
      if (status === 'match') totals.matchingLines += 1;
      else totals.differingLines += 1;
      return {
        day: e.day,
        kind: e.kind,
        model: e.model,
        mode: e.mode,
        ledger: l,
        provider: p,
        difference,
        status,
      };
    });
  return { lines, totals };
}

/**
 * Plain reasons for whatever gap remains, each with the counts that size it.
 * Only factors that are actually present are listed; when the two sides differ
 * and none is present, the gap is reported as UNEXPLAINED rather than guessed at.
 */
export function explainDifferences(
  totals: { difference: { inputTokens: number; outputTokens: number } } | null,
  f: ReconciliationFactors,
): ReconciliationExplanation[] {
  const out: ReconciliationExplanation[] = [];
  if (!f.providerProjectScoped) {
    out.push({
      code: 'PROJECT_SCOPE',
      effect: 'provider_higher',
      detail:
        'Provider figures are organization-wide: every other API project and environment (staging, local, other apps) is included. Set OPENAI_USAGE_PROJECT_ID to the runtime key’s project.',
    });
  }
  if (f.estimated.rows > 0) {
    out.push({
      code: 'ESTIMATED_USAGE',
      effect: 'provider_higher',
      detail:
        'Streams that ended without a usage report. The ledger holds a server-side estimate (excluded from this comparison); the provider holds the real count.',
      rows: f.estimated.rows,
      tokens: f.estimated.tokens,
    });
  }
  if (f.dedicatedDeployment.rows > 0) {
    out.push({
      code: 'DEDICATED_DEPLOYMENT',
      effect: 'ledger_higher',
      detail:
        'Calls routed through a clinic’s own regional deployment are billed to that deployment’s project, not this one. Excluded from the ledger side.',
      rows: f.dedicatedDeployment.rows,
      tokens: f.dedicatedDeployment.tokens,
    });
  }
  const unknown = f.unknownOutcomeRows + f.recoveredUnknownOutcome;
  if (unknown > 0) {
    out.push({
      code: 'UNKNOWN_OUTCOME',
      effect: 'provider_higher',
      detail:
        'Calls whose process failed or died after reaching the provider. The provider may have billed tokens whose usage never came back.',
      rows: unknown,
    });
  }
  if (f.retryUncertainRows > 0) {
    out.push({
      code: 'RETRY_UNCERTAIN',
      effect: 'provider_higher',
      detail:
        'Calls retried inside one request. The provider counts each attempt; the ledger has only the usage of the attempt that answered.',
      rows: f.retryUncertainRows,
    });
  }
  if (f.windowIncludesToday) {
    out.push({
      code: 'PROVIDER_LAG',
      effect: 'ledger_higher',
      detail:
        'The window includes the current UTC day; the provider’s usage data can lag by several minutes, so today’s bucket may still grow.',
    });
  }
  if (f.providerTruncated) {
    out.push({
      code: 'PROVIDER_TRUNCATED',
      effect: 'ledger_higher',
      detail:
        'The provider report was cut at the page limit; use a shorter window.',
    });
  }
  const gap =
    totals &&
    (totals.difference.inputTokens !== 0 ||
      totals.difference.outputTokens !== 0);
  const explaining = out.some((e) => e.code !== 'PROVIDER_LAG');
  if (gap && !explaining && !f.windowIncludesToday) {
    out.push({
      code: 'UNEXPLAINED',
      effect: 'either',
      detail:
        'The two sides differ and none of the known factors is present. Check the lines marked "differs", "ledger_only" and "provider_only".',
    });
  }
  return out;
}
