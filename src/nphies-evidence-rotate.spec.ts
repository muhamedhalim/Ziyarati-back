import { currentOnlyConfig } from './nphies-evidence-rotate';

describe('nphies-evidence-rotate retirement proof configuration', () => {
  it('drops every previous KEK and both credentials keys, and keeps the current KEK', () => {
    const out = currentOnlyConfig({
      NPHIES_EVIDENCE_KMS_KEY_ID: 'alias/current',
      NPHIES_EVIDENCE_KMS_KEY_ID_PREVIOUS: 'alias/old',
      NPHIES_EVIDENCE_LOCAL_KEK: 'current-local',
      NPHIES_EVIDENCE_LOCAL_KEK_PREVIOUS: 'old-local',
      CREDENTIALS_ENCRYPTION_KEY: 'legacy',
      CREDENTIALS_ENCRYPTION_KEY_PREVIOUS: 'legacy-old',
      DATABASE_URL: 'unchanged',
    });
    expect(out).toEqual({
      NPHIES_EVIDENCE_KMS_KEY_ID: 'alias/current',
      NPHIES_EVIDENCE_LOCAL_KEK: 'current-local',
      DATABASE_URL: 'unchanged',
    });
  });

  it('does not modify the configuration it was given', () => {
    const input = {
      NPHIES_EVIDENCE_KMS_KEY_ID_PREVIOUS: 'alias/old',
      CREDENTIALS_ENCRYPTION_KEY: 'legacy',
    };
    currentOnlyConfig(input);
    expect(input).toEqual({
      NPHIES_EVIDENCE_KMS_KEY_ID_PREVIOUS: 'alias/old',
      CREDENTIALS_ENCRYPTION_KEY: 'legacy',
    });
  });
});
