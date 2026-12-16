import { RLS_PILOT_TABLES } from '../../config/rls-context';
import { DATA_CLASSIFICATION } from './data-classification';

/**
 * docs/ADR_RLS_ROLLOUT.md: the RLS pilot set is DERIVED from this registry
 * (every table held only as D3/D4), not hand-picked. The hook's copy lives in
 * `config/` (below the feature modules); this spec keeps the two equal, so a
 * table reclassified here moves in or out of the pilot deliberately.
 */
describe('RLS pilot tables = the D3/D4-only tables of the classification registry', () => {
  it('matches', () => {
    const derived = DATA_CLASSIFICATION.filter(
      (t) =>
        t.classes.length > 0 &&
        t.classes.every((c) => c === 'D3' || c === 'D4'),
    )
      .map((t) => t.table)
      .sort();
    expect([...RLS_PILOT_TABLES].sort()).toEqual(derived);
  });
});
