<<<<<<< HEAD
import { mapMetaTemplateStatus } from './template-status.util';
=======
import { mapMetaTemplateStatus, normalizeRejectionReason } from './template-status.util';
>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4
import { WHATSAPP_TEMPLATE_STATUS } from './whatsapp.constants';

/**
 * This mapping is shared by the pull sync and the create-on-Meta response.
 * The case that matters most is the default: an unrecognised status must never
 * become `approved`, because `getSendableTemplate` treats `approved` as
 * unconditionally sendable.
 */
describe('mapMetaTemplateStatus', () => {
  it.each([
    ['APPROVED', WHATSAPP_TEMPLATE_STATUS.APPROVED],
    ['REJECTED', WHATSAPP_TEMPLATE_STATUS.REJECTED],
<<<<<<< HEAD
    ['PAUSED', WHATSAPP_TEMPLATE_STATUS.DISABLED],
=======
    ['PAUSED', WHATSAPP_TEMPLATE_STATUS.PAUSED],
    ['LIMIT_EXCEEDED', WHATSAPP_TEMPLATE_STATUS.PAUSED],
    ['LOCKED', WHATSAPP_TEMPLATE_STATUS.PAUSED],
    ['REINSTATED', WHATSAPP_TEMPLATE_STATUS.APPROVED],
    ['ARCHIVED', WHATSAPP_TEMPLATE_STATUS.DISABLED],
>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4
    ['DISABLED', WHATSAPP_TEMPLATE_STATUS.DISABLED],
    ['PENDING', WHATSAPP_TEMPLATE_STATUS.PENDING_REVIEW],
    ['IN_APPEAL', WHATSAPP_TEMPLATE_STATUS.PENDING_REVIEW],
    ['PENDING_DELETION', WHATSAPP_TEMPLATE_STATUS.PENDING_REVIEW],
  ])('maps Meta %s → %s', (meta, expected) => {
    expect(mapMetaTemplateStatus(meta)).toBe(expected);
  });

  it('is case-insensitive (Meta has used both cases across API versions)', () => {
    expect(mapMetaTemplateStatus('approved')).toBe(WHATSAPP_TEMPLATE_STATUS.APPROVED);
  });

  it('never treats an unknown status as sendable, and reports it', () => {
    const onUnknown = jest.fn();
<<<<<<< HEAD
    expect(mapMetaTemplateStatus('LIMIT_EXCEEDED', onUnknown)).toBe(
      WHATSAPP_TEMPLATE_STATUS.PENDING_REVIEW,
    );
    expect(onUnknown).toHaveBeenCalledWith('LIMIT_EXCEEDED');
=======
    expect(mapMetaTemplateStatus('SOMETHING_NEW', onUnknown)).toBe(
      WHATSAPP_TEMPLATE_STATUS.PENDING_REVIEW,
    );
    expect(onUnknown).toHaveBeenCalledWith('SOMETHING_NEW');
>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4
  });

  it('treats a missing status as pending rather than approved', () => {
    expect(mapMetaTemplateStatus(undefined)).toBe(WHATSAPP_TEMPLATE_STATUS.PENDING_REVIEW);
  });
});
<<<<<<< HEAD
=======

describe('normalizeRejectionReason', () => {
  it.each([[undefined], [null], [''], ['  '], ['NONE'], ['none']])(
    'treats %j as "no reason"',
    (raw) => {
      expect(normalizeRejectionReason(raw as string | null | undefined)).toBeUndefined();
    },
  );

  it('keeps a real reason', () => {
    expect(normalizeRejectionReason(' INVALID_FORMAT ')).toBe('INVALID_FORMAT');
  });
});
>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4
