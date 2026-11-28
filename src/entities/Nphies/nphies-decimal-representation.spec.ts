import { decimalTransformer } from '../../common/transformers/decimal.transformer';
import { fromCents, toCents } from '../../common/utils/money.util';
import { loadEntityMetadata } from '../../modules/data-governance/entity-metadata.test-util';

/**
 * NPHIES spec 020, task T043 — money representation for NPHIES amounts (Principles XCV, LXXX),
 * following `Payments/decimal-representation.spec.ts`.
 *
 * - Every money column is `numeric(14,2)` at rest and carries the shared `decimalTransformer`.
 * - Every table with a money column also has an explicit ISO-4217 `currency` char(3) column.
 * - Arithmetic uses integer minor units (`toCents`), never floating-point money.
 * - Every numeric column in an NPHIES table is declared here as money or as a non-money quantity, so a
 *   new numeric column forces a decision instead of slipping through unchecked.
 */
const MONEY: Readonly<Record<string, readonly string[]>> = {
  nphies_authorization_items: ['unit_price', 'tax', 'net'],
  nphies_claim_items: ['unit_price', 'tax', 'net', 'patient_share_collected'],
  nphies_claims: ['total_net'],
  nphies_adjudication_items: ['amount'],
  nphies_payment_reconciliations: ['payment_amount', 'received_amount'],
  nphies_reconciliation_allocations: ['amount'],
  nphies_payment_notices: ['amount'],
};

/** Numeric columns that are NOT money: counts, factors and measured values. */
const NON_MONEY_NUMERIC: Readonly<Record<string, readonly string[]>> = {
  nphies_authorization_items: ['quantity', 'factor'],
  nphies_claim_items: ['quantity', 'factor'],
  nphies_adjudication_items: ['value'],
  nphies_supporting_info: ['value_number'],
};

describe('NPHIES money representation (spec 020, T043)', () => {
  let metas: Awaited<ReturnType<typeof loadEntityMetadata>>;
  const table = (name: string) => metas.find((m) => m.tableName === name)!;
  const column = (t: string, c: string) =>
    table(t).columns.find((x) => x.databaseName === c);

  beforeAll(async () => {
    metas = (await loadEntityMetadata()).filter(
      (m) =>
        m.tableName.startsWith('nphies_') ||
        m.tableName === 'insurance_coverages',
    );
  });

  it('declares every money column as numeric(14,2) with the shared decimalTransformer', () => {
    for (const [t, columns] of Object.entries(MONEY)) {
      for (const c of columns) {
        const col = column(t, c);
        expect({ column: `${t}.${c}`, exists: !!col }).toEqual({
          column: `${t}.${c}`,
          exists: true,
        });
        expect({
          column: `${t}.${c}`,
          type: col!.type,
          precision: col!.precision,
          scale: col!.scale,
        }).toEqual({
          column: `${t}.${c}`,
          type: 'decimal',
          precision: 14,
          scale: 2,
        });
        expect({
          column: `${t}.${c}`,
          shared: col!.transformer === decimalTransformer,
        }).toEqual({
          column: `${t}.${c}`,
          shared: true,
        });
      }
    }
  });

  it('gives every table with a money column an explicit ISO-4217 currency char(3)', () => {
    for (const t of Object.keys(MONEY)) {
      const currency = column(t, 'currency');
      expect({
        table: t,
        type: currency?.type,
        length: currency?.length,
      }).toEqual({
        table: t,
        type: 'char',
        length: '3',
      });
    }
    // where the amount is mandatory the currency is mandatory too
    for (const t of Object.keys(MONEY).filter(
      (x) => x !== 'nphies_adjudication_items',
    )) {
      expect({ table: t, nullable: column(t, 'currency')!.isNullable }).toEqual(
        {
          table: t,
          nullable: false,
        },
      );
    }
  });

  it('classifies EVERY numeric column of every NPHIES table as money or non-money, and uses no float', () => {
    const known = new Set([
      ...Object.entries(MONEY).flatMap(([t, cs]) => cs.map((c) => `${t}.${c}`)),
      ...Object.entries(NON_MONEY_NUMERIC).flatMap(([t, cs]) =>
        cs.map((c) => `${t}.${c}`),
      ),
    ]);
    const NUMERIC = new Set([
      'decimal',
      'numeric',
      'float',
      'double precision',
      'real',
    ]);
    const unclassified: string[] = [];
    const floats: string[] = [];
    for (const m of metas) {
      for (const c of m.columns) {
        const type = String(c.type);
        if (!NUMERIC.has(type)) continue;
        if (type !== 'decimal' && type !== 'numeric')
          floats.push(`${m.tableName}.${c.databaseName}`);
        if (!known.has(`${m.tableName}.${c.databaseName}`))
          unclassified.push(`${m.tableName}.${c.databaseName}`);
      }
    }
    expect(floats).toEqual([]);
    expect(unclassified).toEqual([]);
  });

  it('does a net calculation in integer minor units that agrees with the database CHECK, with no float drift', () => {
    // net = (quantity x unit_price) x factor + tax, the V2.7 section 3.5 formula the CHECK enforces.
    const netCents = (
      quantity: number,
      unitPrice: string,
      factor: number,
      tax: string,
    ) => Math.round(quantity * toCents(unitPrice) * factor) + toCents(tax);
    // 0.1 + 0.2 style drift cases
    expect(fromCents(netCents(3, '0.10', 1, '0.00'))).toBe(0.3);
    expect(fromCents(netCents(2.5, '10.10', 1, '0.50'))).toBe(25.75);
    expect(fromCents(netCents(1, '100.00', 0.8, '15.00'))).toBe(95);
    expect(netCents(3, '19.99', 1, '0.00')).toBe(5997);
    // the database tolerance of 0.01 is one minor unit
    expect(
      Math.abs(toCents('25.75') - netCents(2.5, '10.10', 1, '0.50')),
    ).toBeLessThanOrEqual(1);
  });

  it('keeps the quantity, factor and value columns wide enough for fractions (not money precision)', () => {
    expect(column('nphies_claim_items', 'quantity')!.scale).toBe(4);
    expect(column('nphies_claim_items', 'factor')!.scale).toBe(4);
    expect(column('nphies_adjudication_items', 'value')!.scale).toBe(4);
  });
});
