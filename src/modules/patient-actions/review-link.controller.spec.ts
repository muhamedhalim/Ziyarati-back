import { PatientActionPurpose } from '../../entities/enums';
import { PatientActionLinkService } from './patient-action-link.service';
import { ReviewLinkController } from './review-link.controller';

/** Spec 022 (T064) — a review link describes the visit and nothing more; anything else is a 404. */
describe('ReviewLinkController', () => {
  const link = (purpose: PatientActionPurpose) => ({
    purpose,
    tenant: { id: 'clinic-a', name: 'Noor Dental', slug: 'noor-dental' },
    appointment: {
      id: 'appt-1',
      completed_at: new Date('2026-12-01T10:00:00Z'),
      end_at: new Date('2026-12-01T09:30:00Z'),
      staff: { user: { full_name: 'Dr. Amal' } },
      services: [{ service: { name: 'Cleaning' } }],
    },
  });

  function build(resolved: unknown) {
    const links = { resolve: jest.fn().mockResolvedValue(resolved) };
    const dataSource = {
      query: jest.fn().mockResolvedValue([{ phone: '0501234567' }]),
    };
    return {
      controller: new ReviewLinkController(links as never, dataSource as never),
      links,
      dataSource,
    };
  }

  it('describes the visit with a masked phone and no other personal data', async () => {
    const { controller } = build(link(PatientActionPurpose.REVIEW));
    const out = await controller.resolve('secret');
    expect(out).toEqual({
      appointmentId: 'appt-1',
      clinicName: 'Noor Dental',
      clinicSlug: 'noor-dental',
      doctorName: 'Dr. Amal',
      serviceNames: ['Cleaning'],
      completedAt: '2026-12-01T10:00:00.000Z',
      phoneMasked: expect.stringMatching(/^\+9665\*+67$/),
    });
    expect(JSON.stringify(out)).not.toContain('0501234567');
  });

  it.each([
    ['an unknown or expired token', null],
    ['a cancel link', link(PatientActionPurpose.CANCEL)],
    ['a reschedule link', link(PatientActionPurpose.RESCHEDULE)],
  ])('%s is a 404', async (_name, resolved) => {
    const { controller } = build(resolved);
    await expect(controller.resolve('secret')).rejects.toMatchObject({
      statusCode: 404,
    });
  });

  it('an over-long token is a 404 without a lookup', async () => {
    const { controller, links } = build(null);
    await expect(controller.resolve('x'.repeat(500))).rejects.toMatchObject({
      statusCode: 404,
    });
    expect(links.resolve).not.toHaveBeenCalled();
  });

  it('issueReview: a REVIEW link that lives the full 7 days although the visit is past', async () => {
    const save = jest.fn();
    const repo = { save, create: (x: unknown) => x };
    const service = new PatientActionLinkService(repo as never);
    const before = Date.now();
    const secret = await service.issueReview('clinic-a', {
      id: 'appt-1',
      start_at: new Date(before - 86_400_000),
    } as never);
    expect(secret).toMatch(/^[A-Za-z0-9_-]{40,}$/);
    const row = save.mock.calls[0][0] as {
      purpose: string;
      expires_at: Date;
      token_digest: string;
    };
    expect(row.purpose).toBe('REVIEW');
    expect(row.token_digest).not.toContain(secret);
    expect(row.expires_at.getTime()).toBeGreaterThanOrEqual(
      before + 7 * 86_400_000 - 1000,
    );
  });
});
