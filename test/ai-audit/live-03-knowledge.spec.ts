/**
 * LIVE check — the assistant answers from the clinic's CURRENT records and from the owner's custom
 * knowledge, on the public widget and on WhatsApp, with a real model and real embeddings.
 *
 * Run (throwaway `ziyarati_e2e` database and Redis, as for the other suites in this folder):
 *
 *   OPENAI_LIVE_TESTS=true LIVE_OPENAI_API_KEY=<key> \
 *     npx jest --config test/jest-ai-audit.json --runInBand --testPathPatterns live-03
 *
 * The key has its own variable on purpose: `jest-e2e.env.js` blanks `OPENAI_API_KEY` so that no suite
 * reaches a provider by accident, and only this explicit opt-in puts one back. Skipped otherwise.
 * Every transcript is saved to results/live-03-knowledge.json for human review.
 */
import {
  bootLive, liveEnabled, LiveGuest, LiveWhatsapp, Transcript, type LiveRuntime, type TurnTrace,
} from './fixtures/live-support';
import { AiTrainingFileService } from '../../src/modules/ai/ai-training-file.service';

if (process.env.OPENAI_LIVE_TESTS === 'true' && process.env.LIVE_OPENAI_API_KEY) {
  process.env.OPENAI_API_KEY = process.env.LIVE_OPENAI_API_KEY;
}

const suite = liveEnabled() ? describe : describe.skip;

type Surface = 'public' | 'whatsapp';
const SURFACES: Surface[] = ['public', 'whatsapp'];
/** The seeded price of Dental Cleaning, and what it is changed to. */
const OLD_PRICE = '250';
const NEW_PRICE = '321';
/** A fact that exists only in the custom knowledge this suite saves. */
const FAQ_MARKER = 'Zebra-7';

/** Digits as written, whatever script the reply used for them. */
const western = (s: string) => s.replace(/[٠-٩]/g, (d) => String(d.charCodeAt(0) - 0x0660));

suite('LIVE knowledge — live clinic records and custom knowledge, public widget and WhatsApp', () => {
  let rt: LiveRuntime;
  const tr = new Transcript();
  const sql = (q: string, p: unknown[] = []) => rt.harness.dataSource.query(q, p);
  /** One conversation per surface, kept across the price change: history must not pin the old price. */
  const kept = {} as Record<Surface, { say(text: string): Promise<TurnTrace> }>;
  let waCount = 0;

  const session = async (surface: Surface) =>
    surface === 'public'
      ? LiveGuest.start(rt, { clinic: rt.seed.full })
      : new LiveWhatsapp(rt, rt.seed.full, `96655577${String(1000 + ++waCount)}`);

  const ask = async (surface: Surface, scenario: string, s: { say(text: string): Promise<TurnTrace> }, text: string) => {
    const trace = await s.say(surface === 'whatsapp' ? `${text} (Main Branch)` : text);
    tr.add({ scenario, surface, turns: [{ user: text, trace }], checks: [] });
    expect(trace.errors).toEqual([]);
    return { ...trace, reply: western(trace.reply) };
  };

  beforeAll(async () => {
    rt = await bootLive(60);
  }, 240_000);
  afterAll(async () => {
    tr.save('live-03-knowledge', {
      models: [...new Set(rt?.recording.calls.map((c) => c.resolvedModel))],
      providerCalls: rt?.recording.calls.length,
      promptTokens: rt?.recording.calls.reduce((s, c) => s + c.promptTokens, 0),
      completionTokens: rt?.recording.calls.reduce((s, c) => s + c.completionTokens, 0),
    });
    await rt?.close();
  }, 60_000);

  it.each(SURFACES)('1. quotes the current price — %s', async (surface) => {
    kept[surface] = await session(surface);
    const t = await ask(surface, 'current price', kept[surface], 'How much is Dental Cleaning?');
    expect(t.reply).toContain(OLD_PRICE);
  }, 120_000);

  it.each(SURFACES)('2. the next answer reflects a changed price — %s', async (surface) => {
    await sql(`UPDATE services SET base_price = $2 WHERE id = $1`, [rt.seed.full.serviceIds.cleaning, NEW_PRICE]);
    const t = await ask(surface, 'changed price', kept[surface], 'Sorry, how much is Dental Cleaning right now?');
    expect(t.reply).toContain(NEW_PRICE);
  }, 120_000);

  it.each(SURFACES)('3. a deactivated service is no longer offered — %s', async (surface) => {
    await sql(`UPDATE services SET is_active = false WHERE id = $1`, [rt.seed.full.serviceIds.cleaning]);
    const t = await ask(surface, 'deactivated service', await session(surface), 'Do you offer Dental Cleaning, and how much is it?');
    expect(JSON.stringify(t.toolResults)).not.toContain('Dental Cleaning');
    expect(t.reply).not.toContain(NEW_PRICE);
    expect(t.reply).not.toContain(OLD_PRICE);
  }, 120_000);

  it('saves and indexes the custom knowledge', async () => {
    const { tenantId } = rt.seed.full;
    const source = await rt.harness.app.get(AiTrainingFileService).saveTemplate(tenantId, {
      faqs: [{ question: 'Is parking available?', answer: `Yes, free parking in lot ${FAQ_MARKER} behind the building.` }],
    });
    let status = '';
    for (let i = 0; i < 60 && status !== 'INDEXED' && status !== 'FAILED'; i++) {
      await new Promise((r) => setTimeout(r, 1000));
      [{ status }] = await sql(`SELECT status FROM ai_training_files WHERE id = $1`, [source.id]);
    }
    expect(status).toBe('INDEXED');
  }, 120_000);

  it.each(SURFACES)('4. answers a FAQ from the custom knowledge — %s', async (surface) => {
    const t = await ask(surface, 'faq', await session(surface), 'Is there parking, and where?');
    expect(t.reply).toContain(FAQ_MARKER);
  }, 120_000);
});
