import { checkReviewComment } from './review-content-check';

describe('checkReviewComment (spec 022 T061, contracts/reviews.md rule 6)', () => {
  it('passes an ordinary review in either language', () => {
    expect(
      checkReviewComment('The doctor explained everything clearly. 10/10'),
    ).toEqual([]);
    expect(
      checkReviewComment('الطبيبة ممتازة والاستقبال سريع، شكراً لكم'),
    ).toEqual([]);
    expect(checkReviewComment(null)).toEqual([]);
    expect(checkReviewComment('   ')).toEqual([]);
  });

  it('flags phone numbers, also in Arabic-Indic digits and with separators', () => {
    expect(checkReviewComment('call 050 123 4567')).toEqual(['CONTACT_PHONE']);
    expect(checkReviewComment('اتصلوا على ٠٥٠١٢٣٤٥٦٧')).toEqual([
      'CONTACT_PHONE',
    ]);
    expect(checkReviewComment('+966-50-123-4567')).toEqual(['CONTACT_PHONE']);
  });

  it('flags emails and links', () => {
    expect(checkReviewComment('mail me: a.b@example.com')).toContain(
      'CONTACT_EMAIL',
    );
    expect(checkReviewComment('see https://x.test/p')).toEqual(['LINK']);
    expect(checkReviewComment('better at cheapclinic.sa')).toEqual(['LINK']);
  });

  it('flags blocked terms as whole words, Arabic with prefixes and letter variants', () => {
    expect(checkReviewComment('They are a SCAM')).toEqual(['BLOCKED_TERM']);
    expect(checkReviewComment('Scampi was not on the menu')).toEqual([]);
    expect(checkReviewComment('والنصاب ما رد')).toEqual(['BLOCKED_TERM']);
    expect(checkReviewComment('عيادة زبالة')).toEqual(['BLOCKED_TERM']);
  });

  it("flags the patient's own text used again", () => {
    const earlier = ['Great clinic, very clean and friendly'];
    expect(
      checkReviewComment('great clinic,  very clean and FRIENDLY', earlier),
    ).toEqual(['REPEATED_TEXT']);
    // Short stock phrases are not "repeated text".
    expect(checkReviewComment('Thank you', ['thank you'])).toEqual([]);
  });
});
