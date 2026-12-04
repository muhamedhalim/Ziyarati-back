import {
  CredentialFacts,
  TransmitFacts,
  TransmitGuardService,
  decideObaPersistence,
  decideTransmit,
  isCredentialUsable,
} from './transmit-guard';
import { AccessSource } from '../../subscription-billing/tenant-access-decision';

const NOW = new Date('2026-11-28T10:00:00Z');
const cred = (over: Partial<CredentialFacts> = {}): CredentialFacts => ({
  environment: 'production',
  state: 'ACTIVE',
  notBefore: new Date('2026-01-01T00:00:00Z'),
  notAfter: new Date('2027-01-01T00:00:00Z'),
  hasKeyMaterial: true,
  ...over,
});
const facts = (over: Partial<TransmitFacts> = {}): TransmitFacts => ({
  processEnvironment: 'production',
  profileEnvironment: 'production',
  entitlementOn: true,
  featureFlagOn: true,
  branchEnabled: true,
  productionEnabled: true,
  credential: cred(),
  now: NOW,
  ...over,
});

describe('decideTransmit (T061, T062)', () => {
  it('allows a fully enabled production message with a usable credential', () => {
    expect(decideTransmit(facts())).toEqual({ allowed: true });
  });

  it('a simulated process needs no credential', () => {
    expect(
      decideTransmit(
        facts({
          processEnvironment: 'simulated',
          profileEnvironment: 'simulated',
          credential: null,
        }),
      ),
    ).toEqual({ allowed: true });
  });

  it('refuses when NPHIES is disabled in the process', () => {
    expect(
      decideTransmit(facts({ processEnvironment: 'disabled' })),
    ).toMatchObject({
      allowed: false,
      refusal: 'TRANSMISSION_DISABLED',
    });
  });

  it('refuses when the profile environment differs from the process', () => {
    expect(decideTransmit(facts({ profileEnvironment: 'oba' }))).toEqual({
      allowed: false,
      refusal: 'ENVIRONMENT_MISMATCH',
    });
  });

  it('oba refuses until T063 confirms the mode', () => {
    expect(
      decideTransmit(
        facts({
          processEnvironment: 'oba',
          profileEnvironment: 'oba',
          credential: null,
        }),
      ),
    ).toEqual({ allowed: false, refusal: 'OBA_MODE_NOT_CONFIRMED' });
  });

  it.each([
    ['entitlementOn', 'ENTITLEMENT'],
    ['featureFlagOn', 'FEATURE_FLAG'],
    ['branchEnabled', 'BRANCH_FLAG'],
    ['productionEnabled', 'PRODUCTION_ENABLED'],
  ] as const)(
    'refuses with TRANSMISSION_DISABLED when %s is off',
    (field, which) => {
      expect(decideTransmit(facts({ [field]: false }))).toEqual({
        allowed: false,
        refusal: 'TRANSMISSION_DISABLED',
        disabledSwitch: which,
      });
    },
  );

  it('the branch flag is mandatory in every environment, including the simulator', () => {
    expect(
      decideTransmit(
        facts({
          processEnvironment: 'simulated',
          profileEnvironment: 'simulated',
          credential: null,
          branchEnabled: false,
        }),
      ),
    ).toEqual({
      allowed: false,
      refusal: 'TRANSMISSION_DISABLED',
      disabledSwitch: 'BRANCH_FLAG',
    });
  });

  it('the switches are independent: no single one is enough and none implies another', () => {
    for (const over of [
      { entitlementOn: true, branchEnabled: false, productionEnabled: false },
      { entitlementOn: false, branchEnabled: true, productionEnabled: true },
      { entitlementOn: true, branchEnabled: true, productionEnabled: false },
      { entitlementOn: false, branchEnabled: false, productionEnabled: true },
    ]) {
      expect(decideTransmit(facts(over)).allowed).toBe(false);
    }
  });

  it('production_enabled is ignored outside production', () => {
    expect(
      decideTransmit(
        facts({
          processEnvironment: 'simulated',
          profileEnvironment: 'simulated',
          credential: null,
          productionEnabled: false,
        }),
      ),
    ).toEqual({ allowed: true });
  });

  it('the switches are checked before the credential', () => {
    expect(
      decideTransmit(facts({ entitlementOn: false, credential: null })),
    ).toMatchObject({ refusal: 'TRANSMISSION_DISABLED' });
  });

  it.each([
    ['missing', null],
    ['not active', cred({ state: 'PENDING' })],
    ['retired', cred({ state: 'RETIRED' })],
    ['revoked', cred({ state: 'REVOKED', hasKeyMaterial: false })],
    ['expired', cred({ notAfter: new Date('2026-11-01T00:00:00Z') })],
    ['not yet valid', cred({ notBefore: new Date('2026-12-01T00:00:00Z') })],
    ['without key material', cred({ hasKeyMaterial: false })],
    ['of another environment', cred({ environment: 'oba' })],
  ])('refuses with NO_USABLE_CREDENTIAL when the credential is %s', (_n, c) => {
    expect(decideTransmit(facts({ credential: c }))).toEqual({
      allowed: false,
      refusal: 'NO_USABLE_CREDENTIAL',
    });
  });

  it('isCredentialUsable honours the validity window boundaries', () => {
    expect(isCredentialUsable(cred({ notAfter: NOW }), NOW)).toBe(true);
    expect(
      isCredentialUsable(cred({ notAfter: new Date(NOW.getTime() - 1) }), NOW),
    ).toBe(false);
  });
});

describe('TransmitGuardService (fresh reads on every call)', () => {
  function build(
    over: {
      profile?: any;
      cred?: any;
      entitlement?: boolean;
      flag?: boolean;
    } = {},
  ) {
    const profiles = {
      findOne: jest.fn().mockResolvedValue(
        'profile' in over
          ? over.profile
          : {
              id: 'p',
              environment: 'production',
              productionEnabled: true,
              branchEnabled: true,
            },
      ),
    };
    const credentials = {
      findOne: jest.fn().mockResolvedValue(
        'cred' in over
          ? over.cred
          : {
              environment: 'production',
              state: 'ACTIVE',
              notBefore: null,
              notAfter: null,
              privateKeyEnc: 'enc:v1:a',
              certificateChainEnc: 'enc:v1:b',
            },
      ),
    };
    const accessControl = {
      resolve: jest
        .fn()
        .mockResolvedValue({ allowed: over.entitlement ?? true }),
    };
    const flags = { isGranted: jest.fn().mockResolvedValue(over.flag ?? true) };
    const svc = new TransmitGuardService(
      profiles as any,
      credentials as any,
      accessControl as any,
      flags as any,
      {
        environment: 'production',
        nodeEnv: 'production',
      },
    );
    return { svc, profiles, credentials, accessControl, flags };
  }

  it('allows and scopes every read to the tenant', async () => {
    const { svc, profiles, credentials, accessControl, flags } = build();
    expect(await svc.check('t1', 'p1', NOW)).toEqual({ allowed: true });
    expect(profiles.findOne).toHaveBeenCalledWith({
      where: { id: 'p1', tenantId: 't1' },
    });
    expect(credentials.findOne).toHaveBeenCalledWith({
      where: { tenantId: 't1', providerProfileId: 'p1', state: 'ACTIVE' },
    });
    expect(accessControl.resolve).toHaveBeenCalledWith('t1', 'nphies');
    expect(flags.isGranted).toHaveBeenCalledWith('t1', 'nphies');
  });

  it('re-reads the switches each call: off after READY blocks, on again lets it through', async () => {
    const b = build();
    expect(await b.svc.check('t1', 'p1', NOW)).toEqual({ allowed: true });
    b.accessControl.resolve.mockResolvedValue({ allowed: false });
    expect(await b.svc.check('t1', 'p1', NOW)).toMatchObject({
      allowed: false,
      disabledSwitch: 'ENTITLEMENT',
    });
    b.accessControl.resolve.mockResolvedValue({ allowed: true });
    b.flags.isGranted.mockResolvedValue(false);
    expect(await b.svc.check('t1', 'p1', NOW)).toMatchObject({
      allowed: false,
      disabledSwitch: 'FEATURE_FLAG',
    });
    b.flags.isGranted.mockResolvedValue(true);
    expect(await b.svc.check('t1', 'p1', NOW)).toEqual({ allowed: true });
    expect(b.accessControl.resolve).toHaveBeenCalledTimes(4);
  });

  // 2026-12-04: Insurance is a plan feature. A plan that includes it IS the
  // super admin's grant, so its subscriber needs no second per-clinic grant.
  it('a plan with Insurance enabled satisfies the tenant switch without a per-clinic grant', async () => {
    const b = build({ flag: false });
    b.accessControl.resolve.mockResolvedValue({
      allowed: true,
      source: AccessSource.ACTIVE_SUBSCRIPTION,
    });
    expect(await b.svc.check('t1', 'p1', NOW)).toEqual({ allowed: true });
    expect(b.flags.isGranted).not.toHaveBeenCalled();
  });

  it('a plan without Insurance is refused at the entitlement switch', async () => {
    const b = build({ flag: false });
    b.accessControl.resolve.mockResolvedValue({
      allowed: false,
      source: AccessSource.DENIED,
      notInPlan: true,
    });
    expect(await b.svc.check('t1', 'p1', NOW)).toMatchObject({
      allowed: false,
      disabledSwitch: 'ENTITLEMENT',
    });
  });

  it.each([
    AccessSource.TENANT_TRIAL,
    AccessSource.ADMIN_FREE_ACCESS,
    AccessSource.PLATFORM_FREE_MODE,
  ])(
    'a %s entitlement still needs the explicit per-clinic grant to transmit',
    async (source) => {
      const b = build({ flag: false });
      b.accessControl.resolve.mockResolvedValue({ allowed: true, source });
      expect(await b.svc.check('t1', 'p1', NOW)).toMatchObject({
        allowed: false,
        disabledSwitch: 'FEATURE_FLAG',
      });
    },
  );

  it('a profile of another tenant is not found, so nothing is sent', async () => {
    const { svc } = build({ profile: null });
    expect(await svc.check('t1', 'other-tenant-profile', NOW)).toMatchObject({
      allowed: false,
    });
  });

  it('production_enabled off on the profile blocks that profile only', async () => {
    const { svc } = build({
      profile: {
        id: 'p',
        environment: 'production',
        productionEnabled: false,
        branchEnabled: true,
      },
    });
    expect(await svc.check('t1', 'p', NOW)).toMatchObject({
      disabledSwitch: 'PRODUCTION_ENABLED',
    });
  });

  it('branch_enabled off blocks that profile even when entitlement and production_enabled are on', async () => {
    const { svc } = build({
      profile: {
        id: 'p',
        environment: 'production',
        productionEnabled: true,
        branchEnabled: false,
      },
    });
    expect(await svc.check('t1', 'p', NOW)).toEqual({
      allowed: false,
      refusal: 'TRANSMISSION_DISABLED',
      disabledSwitch: 'BRANCH_FLAG',
    });
  });

  it('a missing active credential is NO_USABLE_CREDENTIAL', async () => {
    const { svc } = build({ cred: null });
    expect(await svc.check('t1', 'p', NOW)).toEqual({
      allowed: false,
      refusal: 'NO_USABLE_CREDENTIAL',
    });
  });
});

describe('oba environment guard (T196, Q2, Q36)', () => {
  const oba = (over: Partial<TransmitFacts> = {}) =>
    facts({ processEnvironment: 'oba', profileEnvironment: 'oba', ...over });

  it('refuses a production credential in an oba process before connecting', () => {
    expect(
      decideTransmit(oba({ credential: cred({ environment: 'production' }) })),
    ).toEqual({ allowed: false, refusal: 'ENVIRONMENT_MISMATCH' });
  });

  it('refuses an oba credential in a production process (reverse direction)', () => {
    expect(
      decideTransmit(facts({ credential: cred({ environment: 'oba' }) })),
    ).toEqual({ allowed: false, refusal: 'NO_USABLE_CREDENTIAL' });
  });

  it('refuses a production-tagged tenant profile in an oba process', () => {
    expect(decideTransmit(oba({ profileEnvironment: 'production' }))).toEqual({
      allowed: false,
      refusal: 'ENVIRONMENT_MISMATCH',
    });
  });

  it('persistence: refuses production-tagged profile, credential and non-synthetic data in oba', () => {
    const base = { processEnvironment: 'oba' as const };
    expect(
      decideObaPersistence({ ...base, profileEnvironment: 'production' }),
    ).toMatchObject({ allowed: false });
    expect(
      decideObaPersistence({ ...base, credentialEnvironment: 'production' }),
    ).toMatchObject({ allowed: false });
    expect(
      decideObaPersistence({ ...base, identifiers: ['1012345678'] }), // lint-allow-nonsynthetic
    ).toMatchObject({ allowed: false });
  });

  it('persistence: allows oba-tagged records with reserved synthetic identifiers', () => {
    expect(
      decideObaPersistence({
        processEnvironment: 'oba',
        profileEnvironment: 'oba',
        credentialEnvironment: 'oba',
        identifiers: ['9900000001', 'SYN-M-000000001'],
      }),
    ).toEqual({ allowed: true });
  });

  it('persistence: does not apply outside oba', () => {
    expect(
      decideObaPersistence({
        processEnvironment: 'simulated',
        identifiers: ['1012345678'], // lint-allow-nonsynthetic
      }),
    ).toEqual({ allowed: true });
  });
});
