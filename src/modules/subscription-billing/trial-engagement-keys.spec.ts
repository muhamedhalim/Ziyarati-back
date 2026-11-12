import {
  parseTrialMessageEmailKey,
  trialMessageEmailKey,
} from './trial-engagement-keys';

describe('parseTrialMessageEmailKey — the inverse of trialMessageEmailKey', () => {
  const ID = '3f2b9c1e-8a47-4d6a-9b0e-1c2d3e4f5a6b';

  it('round-trips a ledger row id', () => {
    expect(parseTrialMessageEmailKey(trialMessageEmailKey(ID))).toBe(ID);
  });

  it('is case-insensitive on the id and returns it lower-cased', () => {
    expect(parseTrialMessageEmailKey(`trial-msg:${ID.toUpperCase()}:email`)).toBe(ID);
  });

  it.each([
    null,
    undefined,
    '',
    'welcome:a@b.com:t1',
    `trial-msg:${ID}`,
    `trial-msg:${ID}:email:extra`,
    `xtrial-msg:${ID}:email`,
    'trial-msg:not-a-uuid:email',
    `subscription:${ID}:ended:2026-01-01:c@clinic.test`,
  ])('returns null for %p — every other email is untouched', (key) => {
    expect(parseTrialMessageEmailKey(key as string | null | undefined)).toBeNull();
  });
});
