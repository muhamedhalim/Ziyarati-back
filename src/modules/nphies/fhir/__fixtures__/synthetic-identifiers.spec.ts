import { readdirSync, readFileSync, statSync } from 'fs';
import { join } from 'path';

import {
  findNonSyntheticIdentifiers,
  isObaSafeIdentifier,
  isSyntheticMemberId,
  isSyntheticNationalId,
  lintFixtureText,
  syntheticMemberId,
  syntheticNationalId,
} from './synthetic-identifiers';

const NPHIES_ROOT = join(__dirname, '..', '..');

function walk(dir: string, out: string[] = []): string[] {
  for (const e of readdirSync(dir)) {
    const p = join(dir, e);
    if (statSync(p).isDirectory()) walk(p, out);
    else if (/\.(ts|json)$/.test(e)) out.push(p);
  }
  return out;
}

describe('synthetic identifiers (T195, Q36)', () => {
  it('generates national-id-like values inside the reserved range', () => {
    for (const n of [0, 1, 12345, 99_999_999]) {
      const id = syntheticNationalId(n);
      expect(id).toMatch(/^99\d{8}$/);
      expect(isSyntheticNationalId(id)).toBe(true);
    }
  });

  it('generates member-id-like values inside the reserved range', () => {
    expect(isSyntheticMemberId(syntheticMemberId(7))).toBe(true);
  });

  it('is deterministic', () => {
    expect(syntheticNationalId(42)).toBe(syntheticNationalId(42));
  });

  it('rejects out-of-range sequences', () => {
    expect(() => syntheticNationalId(-1)).toThrow(RangeError);
    expect(() => syntheticNationalId(100_000_000)).toThrow(RangeError);
    expect(() => syntheticMemberId(1.5)).toThrow(RangeError);
  });

  it('real national id and iqama shapes are not synthetic', () => {
    expect(isSyntheticNationalId('1012345678')).toBe(false); // lint-allow-nonsynthetic
    expect(isSyntheticNationalId('2012345678')).toBe(false); // lint-allow-nonsynthetic
    expect(isObaSafeIdentifier('1012345678')).toBe(false); // lint-allow-nonsynthetic
    expect(isObaSafeIdentifier(syntheticNationalId(5))).toBe(true);
  });

  it('the lint flags real-shaped ids and passes reserved ones', () => {
    expect(findNonSyntheticIdentifiers('{"id":"1012345678"}')).toHaveLength(1); // lint-allow-nonsynthetic
    expect(findNonSyntheticIdentifiers('{"id":"2012345678"}')).toHaveLength(1); // lint-allow-nonsynthetic
    expect(
      findNonSyntheticIdentifiers(`{"id":"${syntheticNationalId(1)}"}`),
    ).toHaveLength(0);
  });

  it('the lint ignores longer digit runs and decimals', () => {
    expect(findNonSyntheticIdentifiers('1700000000000')).toHaveLength(0);
    expect(findNonSyntheticIdentifiers('1.2345678901')).toHaveLength(0);
  });

  it('the lint error never echoes the value', () => {
    const real = '1012345678'; // lint-allow-nonsynthetic
    expect(() => lintFixtureText('x.json', `id ${real}`)).toThrow(
      /x\.json: 1 non-synthetic/,
    );
    try {
      lintFixtureText('x.json', `id ${real}`);
    } catch (e) {
      expect((e as Error).message).not.toContain(real);
    }
  });

  it('every NPHIES source and fixture file is clean', () => {
    for (const f of walk(NPHIES_ROOT)) {
      lintFixtureText(f, readFileSync(f, 'utf8'));
    }
  });
});
