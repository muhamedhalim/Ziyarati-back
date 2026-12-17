import { ConfigService } from '@nestjs/config';
import { Logger } from '@nestjs/common';

import { AiTurnGuards } from '../execution/ai-turn-guards';
import {
  mentionsFileNumber,
  withoutFileNumberRequest,
} from './file-number-guard';

describe('file-number guard', () => {
  it.each([
    ['ما هو رقم الملف؟', 'ما هو رقم الهوية الوطنية أو الإقامة؟'],
    [
      'من فضلك أرسل رقم ملفك الطبي.',
      'من فضلك أرسل رقم الهوية الوطنية أو الإقامة.',
    ],
    [
      'أحتاج رقم ملف المريض لإكمال الحجز.',
      'أحتاج رقم الهوية الوطنية أو الإقامة لإكمال الحجز.',
    ],
    [
      'Please send your patient file number.',
      'Please send your National ID or Iqama number.',
    ],
    [
      "What's your medical record number?",
      "What's your National ID or Iqama number?",
    ],
    [
      'Could you share your MRN?',
      'Could you share your National ID or Iqama number?',
    ],
    // the ID is asked for already: only the extra item goes
    ['أرسل الاسم ورقم الهوية ورقم الملف.', 'أرسل الاسم ورقم الهوية.'],
    ['أرسل رقم الملف أو رقم الهوية.', 'أرسل رقم الهوية.'],
    [
      'Please send your National ID and your file number.',
      'Please send your National ID.',
    ],
    [
      'Send your name, file number, and National ID.',
      'Send your name, National ID.',
    ],
  ])('%s', (said, expected) => {
    const out = withoutFileNumberRequest(said);
    expect(out).toBe(expected);
    expect(mentionsFileNumber(out)).toBe(false);
  });

  it.each([
    'لا نحتاج إلى رقم الملف لإتمام الحجز.',
    'رقم الملف غير مطلوب.',
    "You don't need a file number to book.",
    'A medical record number is not required.',
    'Please send your National ID or Iqama number.',
    'موعدك يوم الأحد 12 أبريل الساعة 10:00 صباحًا.',
    'We will file your number plate request', // ordinary words
    'The clinic has 3 branches.',
  ])('left alone: %s', (text) => {
    expect(withoutFileNumberRequest(text)).toBe(text);
  });

  it('changes only the sentence that asks, and keeps line breaks', () => {
    const text =
      "Great choice!\nYou don't need a referral. What is your file number?\n- Dr Omar";
    expect(withoutFileNumberRequest(text)).toBe(
      "Great choice!\nYou don't need a referral. What is your National ID or Iqama number?\n- Dr Omar",
    );
  });

  describe('in a turn', () => {
    const guards = new AiTurnGuards(
      undefined as never,
      undefined as never,
      { get: (_k: string, d: unknown) => d } as unknown as ConfigService,
      new Logger('test'),
      5,
    );
    const said =
      'تمام، اخترت موعد يوم الأحد مع د. عمر في الفرع الرئيسي. لإكمال الحجز أرسل رقم الملف الطبي من فضلك.';

    const stream = (text: string, step: number, redirect?: string) => {
      let shown = '';
      const gate = guards.createStreamingDisclosureGate(
        (d) => (shown += d),
        undefined,
        [],
        redirect,
      );
      for (let i = 0; i < text.length; i += step)
        gate.feed(text.slice(i, i + step));
      return { final: gate.finalize(text), shown: () => shown };
    };

    it.each([1, 7, 60, 500])(
      'streamed in pieces of %i: it is never shown',
      (step) => {
        const { final, shown } = stream(said, step, 'redirect');
        expect(mentionsFileNumber(shown())).toBe(false);
        expect(mentionsFileNumber(final.content)).toBe(false);
        expect(final.content).toContain('رقم الهوية الوطنية أو الإقامة');
        expect(final.blocked).toBe(false);
      },
    );

    it('a harmless mention is still delivered whole', () => {
      const ok = `${'You can book online at any time. '.repeat(4)}You don't need a file number to book. ${'See you soon. '.repeat(6)}`;
      const { final, shown } = stream(ok, 5, 'redirect');
      expect(final.content).toBe(ok);
      expect(shown()).toBe(ok);
    });

    it('the staff assistant is not touched, and the non-streamed path is covered', () => {
      expect(stream(said, 7).final.content).toBe(said);
      expect(
        guards.applyPromptDisclosureCheck(said, undefined, []).content,
      ).toBe(said);
      expect(
        mentionsFileNumber(
          guards.applyPromptDisclosureCheck(said, undefined, [], 'redirect')
            .content,
        ),
      ).toBe(false);
    });
  });
});
