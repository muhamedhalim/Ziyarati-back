import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';

/**
 * Architecture audit X-01: `AiOrchestratorService` is the ONE entry point to
 * the AI engine. A REST route and the `ai.execute` job used to call
 * `AiExecutionService.sendMessage` directly and skipped its gates (channel
 * allow-list, ownership, promised-contact escalation).
 *
 * Pinned statically: no class except the orchestrator may run a turn on an
 * injected `AiExecutionService`. Other engine methods (e.g. recording a staff
 * message) are not turns and stay allowed.
 */
describe('only the orchestrator runs AI turns', () => {
  const SRC = join(__dirname, '..', '..');
  const ALLOWED = new Set([
    ['modules', 'ai-orchestrator', 'ai-orchestrator.service.ts'].join(sep),
  ]);

  function walk(dir: string, out: string[] = []): string[] {
    for (const name of readdirSync(dir)) {
      const p = join(dir, name);
      if (statSync(p).isDirectory()) walk(p, out);
      else if (p.endsWith('.ts') && !p.endsWith('.spec.ts')) out.push(p);
    }
    return out;
  }

  it('no other file calls sendMessage/streamMessage on an injected AiExecutionService', () => {
    const offenders: string[] = [];
    for (const file of walk(SRC)) {
      const rel = relative(SRC, file);
      if (rel === join('modules', 'ai', 'ai-execution.service.ts')) continue;
      const source = readFileSync(file, 'utf8');
      const injected = [
        ...source.matchAll(/(\w+)\??\s*:\s*AiExecutionService\b/g),
      ].map((m) => m[1]);
      for (const name of injected) {
        const turn = new RegExp(
          `\\b${name}\\s*\\.\\s*(sendMessage|streamMessage)\\s*\\(`,
        );
        if (turn.test(source) && !ALLOWED.has(rel)) {
          offenders.push(`${rel} (${name})`);
        }
      }
    }
    expect(offenders).toEqual([]);
  });

  it('the orchestrator itself is still the one that does (the check is live)', () => {
    const source = readFileSync(
      join(SRC, 'modules', 'ai-orchestrator', 'ai-orchestrator.service.ts'),
      'utf8',
    );
    expect(source).toMatch(/private readonly execution: AiExecutionService/);
    expect(source).toMatch(/this\.execution\.sendMessage\(/);
    expect(source).toMatch(/this\.execution\.streamMessage\(/);
  });
});
