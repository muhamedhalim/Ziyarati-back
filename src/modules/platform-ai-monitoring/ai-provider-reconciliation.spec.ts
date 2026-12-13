import {
  compareUsage,
  explainDifferences,
  LedgerUsageLine,
  normalizeModel,
  ReconciliationFactors,
} from './ai-provider-reconciliation';
import type { ProviderUsageLine } from './openai-usage-report.service';

const chat = (
  over: Partial<LedgerUsageLine> = {},
): LedgerUsageLine & ProviderUsageLine => ({
  day: '2026-12-01',
  kind: 'CHAT',
  model: 'gpt-5.6-luna',
  mode: 'STANDARD',
  inputTokens: 1000,
  cachedInputTokens: 300,
  outputTokens: 200,
  requests: 4,
  ...over,
});

const noFactors: ReconciliationFactors = {
  providerProjectScoped: true,
  providerTruncated: false,
  windowIncludesToday: false,
  estimated: { rows: 0, tokens: 0 },
  dedicatedDeployment: { rows: 0, tokens: 0 },
  unknownOutcomeRows: 0,
  retryUncertainRows: 0,
  recoveredUnknownOutcome: 0,
};

describe('provider reconciliation', () => {
  it('a dated snapshot and its alias are the same dashboard line', () => {
    expect(normalizeModel('gpt-4o-mini-2024-07-18')).toBe('gpt-4o-mini');
    expect(normalizeModel('text-embedding-3-small')).toBe(
      'text-embedding-3-small',
    );
  });

  it('identical sides match line by line, with no explanation needed', () => {
    const { lines, totals } = compareUsage(
      [chat()],
      [chat({ model: 'gpt-5.6-luna-2026-10-01' })],
    );
    expect(lines).toHaveLength(1);
    expect(lines[0].status).toBe('match');
    expect(totals.difference).toEqual({
      inputTokens: 0,
      outputTokens: 0,
      requests: 0,
    });
    expect(explainDifferences(totals, noFactors)).toEqual([]);
  });

  it('keeps days, kinds and batch usage apart, and flags lines only one side has', () => {
    const { lines, totals } = compareUsage(
      [chat(), chat({ day: '2026-12-02' })],
      [
        chat(),
        chat({ mode: 'BATCH', inputTokens: 50, outputTokens: 5, requests: 1 }),
        chat({
          kind: 'EMBEDDING',
          model: 'text-embedding-3-small',
          outputTokens: 0,
          cachedInputTokens: 0,
        }),
      ],
    );
    const byStatus = Object.fromEntries(
      lines.map((l) => [`${l.day}|${l.kind}|${l.mode}`, l.status]),
    );
    expect(byStatus).toEqual({
      '2026-12-01|CHAT|STANDARD': 'match',
      '2026-12-01|CHAT|BATCH': 'provider_only',
      '2026-12-01|EMBEDDING|STANDARD': 'provider_only',
      '2026-12-02|CHAT|STANDARD': 'ledger_only',
    });
    expect(totals.differingLines).toBe(3);
  });

  it('a provider-higher gap is explained by the factors present, each with its size', () => {
    const { totals } = compareUsage(
      [chat()],
      [chat({ inputTokens: 1400, outputTokens: 260 })],
    );
    expect(totals.difference).toEqual({
      inputTokens: 400,
      outputTokens: 60,
      requests: 0,
    });
    const codes = explainDifferences(totals, {
      ...noFactors,
      providerProjectScoped: false,
      estimated: { rows: 2, tokens: 300 },
      unknownOutcomeRows: 1,
      recoveredUnknownOutcome: 2,
      retryUncertainRows: 1,
    });
    expect(codes.map((c) => c.code)).toEqual([
      'PROJECT_SCOPE',
      'ESTIMATED_USAGE',
      'UNKNOWN_OUTCOME',
      'RETRY_UNCERTAIN',
    ]);
    expect(codes.find((c) => c.code === 'UNKNOWN_OUTCOME')?.rows).toBe(3);
    expect(codes.find((c) => c.code === 'ESTIMATED_USAGE')).toEqual(
      expect.objectContaining({
        rows: 2,
        tokens: 300,
        effect: 'provider_higher',
      }),
    );
  });

  it('a gap with no known factor is reported as UNEXPLAINED, never guessed at', () => {
    const { totals } = compareUsage([chat()], [chat({ outputTokens: 999 })]);
    expect(explainDifferences(totals, noFactors).map((c) => c.code)).toEqual([
      'UNEXPLAINED',
    ]);
  });

  it("today's bucket is flagged as lagging rather than unexplained", () => {
    const { totals } = compareUsage([chat({ outputTokens: 300 })], [chat()]);
    expect(
      explainDifferences(totals, {
        ...noFactors,
        windowIncludesToday: true,
      }).map((c) => c.code),
    ).toEqual(['PROVIDER_LAG']);
  });
});
