import {
  SERVICE_CATEGORY_DIRECTORY,
  SERVICE_CATEGORY_DIRECTORY_MAIN_COUNT,
  SERVICE_CATEGORY_DIRECTORY_SUB_COUNT,
} from './service-category-directory';

/**
 * The PDF numbers its 230 subcategories 1..230 across the 20 main categories.
 * The last number of each main category as printed — an independent checksum of
 * the transcription: if a line is dropped or moved between groups, a cumulative
 * boundary stops matching.
 */
const PDF_LAST_NUMBER_PER_MAIN = [
  9, 22, 35, 46, 59, 71, 80, 88, 98, 112, 122, 130, 142, 156, 166, 177, 187,
  193, 206, 230,
];

describe('service category directory (PDF transcription)', () => {
  it('has the PDF totals: 20 main categories and 230 subcategories', () => {
    expect(SERVICE_CATEGORY_DIRECTORY).toHaveLength(
      SERVICE_CATEGORY_DIRECTORY_MAIN_COUNT,
    );
    const subs = SERVICE_CATEGORY_DIRECTORY.reduce(
      (n, g) => n + g.children.length,
      0,
    );
    expect(subs).toBe(SERVICE_CATEGORY_DIRECTORY_SUB_COUNT);
    expect(SERVICE_CATEGORY_DIRECTORY_MAIN_COUNT).toBe(20);
    expect(SERVICE_CATEGORY_DIRECTORY_SUB_COUNT).toBe(230);
  });

  it("keeps every main category's last PDF item number (no line moved between groups)", () => {
    let running = 0;
    const lastNumbers = SERVICE_CATEGORY_DIRECTORY.map((g) => {
      running += g.children.length;
      return running;
    });
    expect(lastNumbers).toEqual(PDF_LAST_NUMBER_PER_MAIN);
  });

  it('has no blank, padded or double-spaced names', () => {
    const all = SERVICE_CATEGORY_DIRECTORY.flatMap((g) => [
      g.name,
      ...g.children,
    ]);
    for (const n of all) {
      expect(n.length).toBeGreaterThan(0);
      expect(n).toBe(n.trim());
      expect(n).not.toMatch(/\s{2,}/);
      // Arabic only (plus spaces and the damma in «بُعد»): nothing Latin slipped in.
      expect(n).toMatch(/^[؀-ۿ ]+$/);
    }
  });

  it('has unique main names and unique subcategory names within each main', () => {
    const mains = SERVICE_CATEGORY_DIRECTORY.map((g) => g.name);
    expect(new Set(mains).size).toBe(mains.length);
    for (const g of SERVICE_CATEGORY_DIRECTORY) {
      expect(new Set(g.children).size).toBe(g.children.length);
    }
  });

  it('documents the source quirks that the hierarchy has to tolerate', () => {
    // Same subcategory name under two different mains (all kept, as printed).
    const seen = new Map<string, string[]>();
    for (const g of SERVICE_CATEGORY_DIRECTORY) {
      for (const c of g.children) seen.set(c, [...(seen.get(c) ?? []), g.name]);
    }
    const repeated = [...seen.entries()]
      .filter(([, parents]) => parents.length > 1)
      .map(([name]) => name)
      .sort();
    expect(repeated).toEqual(
      [
        'قلب الأطفال',
        'تغذية الأطفال',
        'جراحة الأطفال',
        'جراحة الوجه والفكين',
        'جراحة اليد',
        'جراحة المسالك البولية',
      ].sort(),
    );
    // A subcategory named exactly like its own main category.
    const sameAsMain = SERVICE_CATEGORY_DIRECTORY.filter((g) =>
      g.children.includes(g.name),
    ).map((g) => g.name);
    expect(sameAsMain).toEqual(['النساء والولادة', 'الأنف والأذن والحنجرة']);
  });
});
