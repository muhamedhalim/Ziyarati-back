import {
  ClaimNetError,
  computeItemNet,
  computeLines,
  toMinor,
} from './claim-net';

describe('claim item net (T119, IG-CHK037; V2.7 §3.5)', () => {
  it('net = (quantity x unit price) x factor + tax', () => {
    expect(
      computeItemNet({ quantity: 2, unitPrice: 50, factor: 1.5, tax: 15 }),
    ).toBe(165);
    expect(computeItemNet({ quantity: 3, unitPrice: 10.25 })).toBe(30.75);
  });

  it('the factor defaults to 1 and the tax to 0', () => {
    expect(computeItemNet({ quantity: 1, unitPrice: 99.99 })).toBe(99.99);
    expect(
      computeItemNet({ quantity: 1, unitPrice: 99.99, factor: undefined }),
    ).toBe(99.99);
  });

  it('rounds half up, once, on the product, before the tax is added', () => {
    // 0.5 x 0.01 = 0.005 -> 0.01 (half up); tax 0.004 is two-decimal only so is refused below
    expect(computeItemNet({ quantity: 0.5, unitPrice: 0.01 })).toBe(0.01);
    // 1.005 is not exactly representable as a double: minor-unit arithmetic still rounds the PRODUCT half up
    expect(computeItemNet({ quantity: 1, unitPrice: 0.01, factor: 0.5 })).toBe(
      0.01,
    );
    expect(computeItemNet({ quantity: 3, unitPrice: 0.33, factor: 1 })).toBe(
      0.99,
    );
    // 33.335 x 3 would be 100.005 in floats; here the unit price has two decimals so the product is exact
    expect(computeItemNet({ quantity: 3, unitPrice: 33.33, tax: 0.01 })).toBe(
      100,
    );
  });

  it('is exact where floating point is not (0.1 + 0.2 style sums)', () => {
    const lines = Array.from({ length: 10 }, (_, i) => ({
      sequence: i + 1,
      quantity: 1,
      unitPrice: 0.1,
    }));
    expect(computeLines(lines).totalNet).toBe(1);
    expect(computeItemNet({ quantity: 1, unitPrice: 0.1, tax: 0.2 })).toBe(0.3);
  });

  it('keeps the CHECK of the table true: |net - ((qty x price) x factor + tax)| <= 0.01', () => {
    const cases = [
      { quantity: 1.2345, unitPrice: 77.77, factor: 0.9, tax: 3.14 },
      { quantity: 7, unitPrice: 13.13, factor: 1.0001, tax: 0 },
      { quantity: 0.0001, unitPrice: 99999999.99, factor: 1, tax: 0 },
    ];
    for (const c of cases) {
      const net = computeItemNet(c);
      const exact = c.quantity * c.unitPrice * c.factor + c.tax;
      expect(Math.abs(net - exact)).toBeLessThanOrEqual(0.01);
    }
  });

  it('refuses negative, non-finite, zero quantity or factor, and over-precise values', () => {
    expect(() => computeItemNet({ quantity: 0, unitPrice: 1 })).toThrow(
      ClaimNetError,
    );
    expect(() => computeItemNet({ quantity: 1, unitPrice: -1 })).toThrow(
      ClaimNetError,
    );
    expect(() =>
      computeItemNet({ quantity: 1, unitPrice: 1, factor: 0 }),
    ).toThrow(ClaimNetError);
    expect(() =>
      computeItemNet({ quantity: 1, unitPrice: 1, tax: -1 }),
    ).toThrow(ClaimNetError);
    expect(() =>
      computeItemNet({ quantity: Number.NaN, unitPrice: 1 }),
    ).toThrow(ClaimNetError);
    expect(() => computeItemNet({ quantity: Infinity, unitPrice: 1 })).toThrow(
      ClaimNetError,
    );
    expect(() => computeItemNet({ quantity: 1, unitPrice: 1.005 })).toThrow(
      /more than 2 decimals/,
    );
    expect(() => computeItemNet({ quantity: 1.00001, unitPrice: 1 })).toThrow(
      /more than 4 decimals/,
    );
    expect(() => toMinor(1.234)).toThrow(ClaimNetError);
  });

  describe('package and child rules (PD-5-01)', () => {
    const pkg = {
      sequence: 1,
      quantity: 1,
      unitPrice: 300,
      tax: 45,
      isPackage: true,
    };
    const child = (sequence: number) => ({
      sequence,
      quantity: 1,
      unitPrice: 0,
      packageSequence: 1,
    });

    it('a package line carries the package net; its children add nothing to the total', () => {
      const r = computeLines([
        pkg,
        child(2),
        child(3),
        { sequence: 4, quantity: 1, unitPrice: 10 },
      ]);
      expect(r.totalNet).toBe(355);
      expect(r.lines.map((l) => [l.sequence, l.net, l.child])).toEqual([
        [1, 345, false],
        [2, 0, true],
        [3, 0, true],
        [4, 10, false],
      ]);
    });

    it('a child with a price or tax, a child of a non-package, a package with quantity != 1 are refused', () => {
      expect(() => computeLines([pkg, { ...child(2), unitPrice: 1 }])).toThrow(
        /package child/,
      );
      expect(() => computeLines([pkg, { ...child(2), tax: 1 }])).toThrow(
        /package child/,
      );
      expect(() =>
        computeLines([{ sequence: 1, quantity: 1, unitPrice: 5 }, child(2)]),
      ).toThrow(/not a package line/);
      expect(() => computeLines([{ ...pkg, quantity: 2 }])).toThrow(
        /quantity is 1/,
      );
      expect(() =>
        computeLines([pkg, { ...child(2), isPackage: true }]),
      ).toThrow(/cannot be a package/);
    });

    it('a duplicate or invalid sequence is refused', () => {
      expect(() =>
        computeLines([
          { sequence: 1, quantity: 1, unitPrice: 1 },
          { sequence: 1, quantity: 1, unitPrice: 1 },
        ]),
      ).toThrow(/Duplicate/);
      expect(() =>
        computeLines([{ sequence: 0, quantity: 1, unitPrice: 1 }]),
      ).toThrow(/positive integer/);
    });
  });
});
