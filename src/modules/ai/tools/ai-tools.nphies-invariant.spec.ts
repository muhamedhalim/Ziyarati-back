/**
 * NPHIES spec 020, task T091 (XC, XLII) — no NPHIES write tool may be registered for the AI assistant.
 * Adding a submit, cancel, confirm or any other NPHIES tool fails this test. The assistant may still read the
 * patient's own insurance STATUS through the existing read-only tool; it never starts a transaction with a payer.
 */
import { AI_TOOL, AI_TOOLS, AI_TOOL_PERMISSION } from './ai-tools.constants';

const FORBIDDEN_NAME =
  /nphies|eligibility|prior[_-]?auth|preauth|pre[_-]?authorization|claim|submit|adjudicat|reconcil|payment[_-]?notice|insurance[_-]?(submit|claim|cancel|confirm)/i;

describe('AI tools — NPHIES invariant (T091)', () => {
  const names = AI_TOOLS.map(
    (t) =>
      (t as { name?: string; function?: { name?: string } }).name ??
      (t as any).function?.name ??
      '',
  );

  it('inspects a non-empty registry', () => {
    expect(AI_TOOLS.length).toBeGreaterThan(5);
    expect(names.every((n) => typeof n === 'string' && n.length > 0)).toBe(
      true,
    );
  });

  it('registers no tool whose name touches NPHIES, eligibility, prior authorization, claims or payments', () => {
    const offenders = [...names, ...Object.values(AI_TOOL)].filter((n) =>
      FORBIDDEN_NAME.test(n),
    );
    expect(offenders).toEqual([]);
  });

  it('maps no tool to an nphies.* permission', () => {
    const perms = Object.values(AI_TOOL_PERMISSION).map(String);
    expect(
      perms.filter(
        (p) =>
          p.startsWith('nphies.') || p.startsWith('platform.support.nphies'),
      ),
    ).toEqual([]);
  });

  it('the only insurance tool is the read-only status lookup', () => {
    const insurance = names.filter((n) => /insur/i.test(n));
    expect(insurance).toEqual([AI_TOOL.GET_CUSTOMER_INSURANCE_STATUS]);
    expect(AI_TOOL.GET_CUSTOMER_INSURANCE_STATUS).toMatch(/^get_/);
  });

  it('no tool description promises to contact a payer or insurer', () => {
    for (const t of AI_TOOLS) {
      const text = JSON.stringify(t).toLowerCase();
      expect(text).not.toMatch(
        /submit (a |the )?claim|send (a |the )?claim|contact (the )?payer|nphies/,
      );
    }
  });
});
