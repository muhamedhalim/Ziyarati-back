import { allocateVisitLines } from './sale-line-allocation';

const lines = (...p: number[]) => p.map((priceCents) => ({ priceCents }));
const sum = (a: number[]) => a.reduce((x, y) => x + y, 0);

describe('allocateVisitLines (R5, FR-085)', () => {
  it('300 + 200 sold for 400 (a 100 discount) → 240 / 160', () => {
    expect(allocateVisitLines(40_000, lines(30_000, 20_000))).toEqual([
      24_000, 16_000,
    ]);
  });

  it('a single line takes the whole amount', () => {
    expect(allocateVisitLines(25_000, lines(30_000))).toEqual([25_000]);
  });

  it('equal lines: the remainder cent goes to the FIRST line (ties → creation order)', () => {
    expect(allocateVisitLines(100, lines(100, 100, 100))).toEqual([34, 33, 33]);
    expect(allocateVisitLines(101, lines(5, 5, 5))).toEqual([35, 33, 33]);
  });

  it('the remainder goes to the LARGEST line, not the first', () => {
    // 100 over 1:2 → floors 33 / 66, remainder 1 → the larger line
    expect(allocateVisitLines(100, lines(100, 200))).toEqual([33, 67]);
  });

  it('every line priced 0 → the whole amount on the first line', () => {
    expect(allocateVisitLines(5_000, lines(0, 0, 0))).toEqual([5_000, 0, 0]);
  });

  it('a zero-priced line beside priced ones gets nothing', () => {
    expect(allocateVisitLines(10_000, lines(0, 10_000))).toEqual([0, 10_000]);
  });

  it('a zero total allocates zero everywhere', () => {
    expect(allocateVisitLines(0, lines(100, 200))).toEqual([0, 0]);
  });

  it('is deterministic and ALWAYS sums to the total (property check over many inputs)', () => {
    let seed = 12345;
    const rnd = (n: number) => {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      return seed % n;
    };
    for (let i = 0; i < 500; i++) {
      const n = 1 + rnd(6);
      const prices = Array.from({ length: n }, () => rnd(1_000_000));
      const total = rnd(5_000_000);
      const a = allocateVisitLines(total, lines(...prices));
      expect(sum(a)).toBe(total);
      expect(a.every((x) => Number.isInteger(x) && x >= 0)).toBe(true);
      expect(allocateVisitLines(total, lines(...prices))).toEqual(a);
    }
  });

  it('refuses no lines and a fractional or negative amount (never silently mis-allocates)', () => {
    expect(() => allocateVisitLines(100, [])).toThrow(RangeError);
    expect(() => allocateVisitLines(10.5, lines(1))).toThrow(RangeError);
    expect(() => allocateVisitLines(-1, lines(1))).toThrow(RangeError);
    expect(() => allocateVisitLines(100, lines(-5, 5))).toThrow(RangeError);
  });
});
