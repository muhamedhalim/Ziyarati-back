import { maskMemberId } from './coverage.service';

describe('maskMemberId (T096)', () => {
  it('shows the last four characters of a long id and nothing of a short one', () => {
    expect(maskMemberId('9912345678')).toBe('****5678');
    expect(maskMemberId('12345678')).toBe('****5678');
    expect(maskMemberId('1234567')).toBe('****');
    expect(maskMemberId('')).toBe('');
    expect(maskMemberId(null)).toBe('');
  });

  it('has a length that does not depend on the id length', () => {
    expect(maskMemberId('A'.repeat(9)).length).toBe(
      maskMemberId('B'.repeat(40)).length,
    );
  });
});
