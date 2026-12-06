import {
  CONSENT_WORDING_VERSIONS,
  PreferencesService,
} from './preferences.service';

/**
 * Spec 022 (T054) — preferences and consent: defaults, the wording allow-list, one consent event
 * per real change (none for saving the same value), per-clinic marketing through CustomerService,
 * and every marketing choice checked before any is written.
 */
describe('PreferencesService', () => {
  const ME = { id: 'pat-1', sid: 's' };
  const WORDING = CONSENT_WORDING_VERSIONS[0];

  const clinic = (over: Record<string, unknown> = {}) => ({
    tenant_id: 't-1',
    customer_id: 'c-1',
    clinic_slug: 'noor-dental',
    clinic_name: 'Noor Dental',
    marketing_opt_in: false,
    opted_out_at: null,
    ...over,
  });

  function build({
    enabled = true,
    prefs = null as Record<string, unknown> | null,
    clinics = [clinic()],
    changed = true,
  } = {}) {
    const prefsRepo = {
      findOne: jest.fn().mockResolvedValue(prefs),
      save: jest.fn().mockResolvedValue(undefined),
    };
    const eventsRepo = { insert: jest.fn().mockResolvedValue(undefined) };
    const em = {
      query: jest.fn(async (sql: string) =>
        sql.includes('patient_customer_links') ? clinics : [],
      ),
      getRepository: jest.fn((entity: { name: string }) =>
        entity.name === 'PatientConsentEvent' ? eventsRepo : prefsRepo,
      ),
    };
    const dataSource = {
      manager: em,
      transaction: jest.fn(async (work: (e: typeof em) => unknown) => work(em)),
    };
    const customers = {
      setMarketingConsentFromPortal: jest.fn().mockResolvedValue(changed),
    };
    const config = { get: jest.fn(() => (enabled ? 'true' : undefined)) };
    const service = new PreferencesService(
      dataSource as never,
      customers as never,
      config as never,
    );
    return { service, prefsRepo, eventsRepo, customers };
  }

  it('is a 404 while the portal flag is off', async () => {
    await expect(
      build({ enabled: false }).service.get(ME),
    ).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
  });

  it('answers the defaults and the clinics holding the patient’s own record', async () => {
    const view = await build({
      clinics: [
        clinic({ marketing_opt_in: true }),
        clinic({
          tenant_id: 't-2',
          clinic_slug: 'shams',
          clinic_name: 'Shams',
          opted_out_at: new Date(),
        }),
      ],
    }).service.get(ME);
    expect(view).toEqual({
      appointmentReminders: true,
      serviceRecalls: false,
      channels: ['whatsapp'],
      marketing: [
        {
          clinicSlug: 'noor-dental',
          clinicName: 'Noor Dental',
          optedIn: true,
          stoppedByReply: false,
        },
        {
          clinicSlug: 'shams',
          clinicName: 'Shams',
          optedIn: false,
          stoppedByReply: true,
        },
      ],
    });
  });

  it.each([undefined, '', 'made-up'])(
    'refuses an unknown consent wording (%p)',
    async (wording) => {
      const { service, prefsRepo } = build();
      await expect(
        service.update(ME, { appointmentReminders: false }, wording),
      ).rejects.toMatchObject({
        publicContext: { reason: 'CONSENT_WORDING_UNKNOWN' },
      });
      expect(prefsRepo.save).not.toHaveBeenCalled();
    },
  );

  it('records one consent event per changed consent, with the wording', async () => {
    const { service, prefsRepo, eventsRepo } = build();
    await service.update(
      ME,
      { appointmentReminders: false, serviceRecalls: true },
      WORDING,
    );
    expect(prefsRepo.save).toHaveBeenCalledWith({
      patient_id: 'pat-1',
      appointment_reminders: false,
      service_recalls: true,
      channels: ['whatsapp'],
    });
    expect(eventsRepo.insert).toHaveBeenCalledWith([
      expect.objectContaining({
        consent_type: 'APPOINTMENT_REMINDERS',
        granted: false,
        tenantId: null,
        source: 'PORTAL',
        wording_version: WORDING,
      }),
      expect.objectContaining({
        consent_type: 'SERVICE_RECALLS',
        granted: true,
      }),
    ]);
  });

  it('records nothing when the value is unchanged', async () => {
    const { service, prefsRepo, eventsRepo } = build({
      prefs: {
        appointment_reminders: false,
        service_recalls: false,
        channels: ['whatsapp'],
      },
    });
    await service.update(ME, { appointmentReminders: false }, WORDING);
    expect(prefsRepo.save).not.toHaveBeenCalled();
    expect(eventsRepo.insert).not.toHaveBeenCalled();
  });

  it('changes channels without a consent event', async () => {
    const { service, prefsRepo, eventsRepo } = build();
    await service.update(ME, { channels: ['whatsapp', 'email'] }, WORDING);
    expect(prefsRepo.save).toHaveBeenCalled();
    expect(eventsRepo.insert).not.toHaveBeenCalled();
  });

  it('writes per-clinic marketing on the clinic record and logs it with the clinic', async () => {
    const { service, customers, eventsRepo } = build();
    await service.update(
      ME,
      { marketing: [{ clinicSlug: 'noor-dental', optedIn: true }] },
      WORDING,
    );
    expect(customers.setMarketingConsentFromPortal).toHaveBeenCalledWith(
      't-1',
      'c-1',
      true,
    );
    expect(eventsRepo.insert).toHaveBeenCalledWith([
      expect.objectContaining({
        consent_type: 'MARKETING',
        tenantId: 't-1',
        granted: true,
      }),
    ]);
  });

  it('a clinic that does not hold the patient’s record is a 404', async () => {
    const { service, customers } = build();
    await expect(
      service.update(
        ME,
        { marketing: [{ clinicSlug: 'elsewhere', optedIn: true }] },
        WORDING,
      ),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(customers.setMarketingConsentFromPortal).not.toHaveBeenCalled();
  });

  it('checks every marketing choice before writing any (stopped by reply ⇒ 409, nothing changed)', async () => {
    const { service, customers } = build({
      clinics: [
        clinic(),
        clinic({
          tenant_id: 't-2',
          customer_id: 'c-2',
          clinic_slug: 'shams',
          opted_out_at: new Date(),
        }),
      ],
    });
    await expect(
      service.update(
        ME,
        {
          marketing: [
            { clinicSlug: 'noor-dental', optedIn: true },
            { clinicSlug: 'shams', optedIn: true },
          ],
        },
        WORDING,
      ),
    ).rejects.toMatchObject({ publicContext: { reason: 'MARKETING_STOPPED' } });
    expect(customers.setMarketingConsentFromPortal).not.toHaveBeenCalled();
  });

  it('no event when the clinic record already had that answer', async () => {
    const { service, eventsRepo } = build({ changed: false });
    await service.update(
      ME,
      { marketing: [{ clinicSlug: 'noor-dental', optedIn: false }] },
      WORDING,
    );
    expect(eventsRepo.insert).not.toHaveBeenCalled();
  });
});
