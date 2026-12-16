import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import {
  checkDoctorChoice,
  DRAFT_SLOT_REFUSAL,
  verifyDraftSlot,
} from './booking-draft-rules';

/**
 * D8 / audit 6.2: the website flow, the website assistant and the WhatsApp
 * assistant share one rule for choosing a doctor and recording a time.
 */
describe('booking-draft-rules', () => {
  const start = new Date(Date.now() + 86_400_000);

  const facts = (opts: {
    roster?: string[];
    configured?: string[];
    selection?: {
      minutes: number;
      notOfferedAtBranch?: string[];
      notOfferedByDoctor?: string[];
    };
    slot?: { bookable: boolean; reasons?: string[] };
  }) => {
    const listBranchDoctors = jest.fn(
      async (_t: string, _b: string, f?: { serviceIds?: string[] }) =>
        (f?.serviceIds ? (opts.configured ?? []) : (opts.roster ?? [])).map(
          (id) => ({ id }),
        ),
    );
    const serviceSelection = jest.fn(async () => ({
      minutes: opts.selection?.minutes ?? 30,
      notOfferedAtBranch: opts.selection?.notOfferedAtBranch ?? [],
      notOfferedByDoctor: opts.selection?.notOfferedByDoctor ?? [],
    }));
    const verifySlot = jest.fn(async () => ({
      bookable: opts.slot?.bookable ?? true,
      reasonCodes: [],
      reasons: opts.slot?.reasons ?? [],
    }));
    return {
      discovery: { listBranchDoctors, serviceSelection } as never,
      availability: { verifySlot } as never,
      listBranchDoctors,
      serviceSelection,
      verifySlot,
    };
  };

  describe('checkDoctorChoice', () => {
    it('a doctor off the branch roster is refused without a second lookup', async () => {
      const f = facts({ roster: ['d2'] });
      await expect(
        checkDoctorChoice(f, 't', 'b', 'd1', ['s1']),
      ).resolves.toEqual({ atBranch: false, performsServices: false });
      expect(f.listBranchDoctors).toHaveBeenCalledTimes(1);
    });

    it('no service chosen yet: performs trivially', async () => {
      const f = facts({ roster: ['d1'] });
      await expect(checkDoctorChoice(f, 't', 'b', 'd1', [])).resolves.toEqual({
        atBranch: true,
        performsServices: true,
      });
    });

    it('checks the chosen services with the CONFIGURED rule', async () => {
      const f = facts({ roster: ['d1'], configured: [] });
      await expect(
        checkDoctorChoice(f, 't', 'b', 'd1', ['s1']),
      ).resolves.toEqual({ atBranch: true, performsServices: false });
      expect(f.listBranchDoctors).toHaveBeenLastCalledWith('t', 'b', {
        serviceIds: ['s1'],
        configuredOnly: true,
      });
    });
  });

  describe('verifyDraftSlot', () => {
    const draft = { branchId: 'b', staffId: 'd1', serviceIds: ['s1'], start };

    it('sizes the slot by the services WITH the doctor, then asks the engine', async () => {
      const f = facts({ selection: { minutes: 45 } });
      await expect(verifyDraftSlot(f, 't', draft)).resolves.toEqual({
        bookable: true,
        minutes: 45,
        reasons: [],
      });
      expect(f.serviceSelection).toHaveBeenCalledWith('t', 'b', ['s1'], {
        staffId: 'd1',
      });
      expect(f.verifySlot).toHaveBeenCalledWith('t', {
        branchId: 'b',
        staffId: 'd1',
        start,
        minutes: 45,
      });
    });

    it.each([
      ['no duration', { minutes: 0 }],
      [
        'not offered at the branch',
        { minutes: 30, notOfferedAtBranch: ['s1'] },
      ],
      [
        'not performed by the doctor',
        { minutes: 30, notOfferedByDoctor: ['s1'] },
      ],
    ])(
      'refuses when the service is %s, before the engine',
      async (_l, selection) => {
        const f = facts({ selection });
        const res = await verifyDraftSlot(f, 't', draft);
        expect(res).toMatchObject({
          bookable: false,
          refusal: DRAFT_SLOT_REFUSAL.SERVICE_NOT_BOOKABLE,
        });
        expect(f.verifySlot).not.toHaveBeenCalled();
      },
    );

    it('passes the engine refusal through', async () => {
      const f = facts({ slot: { bookable: false, reasons: ['taken'] } });
      await expect(verifyDraftSlot(f, 't', draft)).resolves.toEqual({
        bookable: false,
        refusal: DRAFT_SLOT_REFUSAL.SLOT_UNAVAILABLE,
        minutes: 30,
        reasons: ['taken'],
      });
    });
  });

  it('every channel records a time and a doctor through these rules (no private copy)', () => {
    const src = (p: string) => readFileSync(join(__dirname, '..', p), 'utf8');
    const channels = {
      flow: src('public-booking/public-booking-flow.service.ts'),
      website: src('ai/tools/ai-tool-public-booking.handler.ts'),
      whatsapp: src('ai/tools/ai-tool-whatsapp-booking.handler.ts'),
    };
    for (const [name, text] of Object.entries(channels)) {
      expect({ name, uses: /verifyDraftSlot\(/.test(text) }).toEqual({
        name,
        uses: true,
      });
      // The engine's slot check is reached only through the shared rule.
      expect({ name, direct: /\.verifySlot\(/.test(text) }).toEqual({
        name,
        direct: false,
      });
    }
    expect(channels.flow).toMatch(/checkDoctorChoice\(/);
    expect(channels.website).toMatch(/checkDoctorChoice\(/);
  });
});
