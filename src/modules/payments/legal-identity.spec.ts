import { legalIdentityConflicts, legalNameFor } from './legal-identity';

const TAX = {
  legal_name_ar: 'شركة زياراتي الطبية',
  legal_name_en: 'Ziyarati Medical Company',
  cr_number: '1010123456',
};

describe('legal identity (settings audit T-09)', () => {
  describe('legalIdentityConflicts', () => {
    it('accepts either registered name, ignoring case, spacing and direction marks', () => {
      expect(
        legalIdentityConflicts(
          {
            legalName: '  ZIYARATI   medical company ',
            commercialRegistrationNumber: '1010 123 456',
          },
          TAX,
        ),
      ).toEqual([]);
      expect(
        legalIdentityConflicts({ legalName: '\u200fشركة زياراتي الطبية' }, TAX),
      ).toEqual([]);
    });

    it('names every field that differs', () => {
      expect(
        legalIdentityConflicts(
          {
            legalName: 'Other Co.',
            commercialRegistrationNumber: '2020202020',
          },
          TAX,
        ),
      ).toEqual(['legalName', 'commercialRegistrationNumber']);
    });

    it('never conflicts without a Tax Profile, with a blank value, or where the Tax Profile is empty', () => {
      expect(legalIdentityConflicts({ legalName: 'X' }, null)).toEqual([]);
      expect(legalIdentityConflicts({ legalName: '  ' }, TAX)).toEqual([]);
      expect(
        legalIdentityConflicts(
          { legalName: 'X', commercialRegistrationNumber: '1' },
          { legal_name_ar: null, legal_name_en: '', cr_number: null },
        ),
      ).toEqual([]);
    });
  });

  describe('legalNameFor', () => {
    it('prints the document language first and falls back to the other', () => {
      expect(legalNameFor(TAX, 'ar')).toBe('شركة زياراتي الطبية');
      expect(legalNameFor(TAX, 'en')).toBe('Ziyarati Medical Company');
      expect(legalNameFor({ ...TAX, legal_name_en: null }, 'en')).toBe(
        'شركة زياراتي الطبية',
      );
      expect(
        legalNameFor(
          { ...TAX, legal_name_ar: null, legal_name_en: null },
          'ar',
        ),
      ).toBeNull();
      expect(legalNameFor(null, 'ar')).toBeNull();
    });
  });
});
