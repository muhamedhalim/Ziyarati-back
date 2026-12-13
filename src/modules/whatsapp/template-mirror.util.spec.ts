import { WhatsappTemplate } from '../../entities/WhatsApp/WhatsappTemplate';
import { applyRemoteTemplate } from './template-mirror.util';

describe('applyRemoteTemplate — Meta state next to the mapped status', () => {
  const at = new Date('2026-12-13T00:00:00Z');
  const base = { id: 'm1', name: 'n', language: 'ar' };

  it('keeps Meta’s raw status, quality rating and announced recategorisation', () => {
    const row = {} as WhatsappTemplate;
    applyRemoteTemplate(
      row,
      {
        ...base,
        status: 'LIMIT_EXCEEDED',
        category: 'UTILITY',
        qualityScore: { score: 'red', date: 1_760_000_000 },
        previousCategory: 'MARKETING',
        correctCategory: 'MARKETING',
      },
      at,
    );
    expect(row).toMatchObject({
      status: 'paused',
      meta_status: 'LIMIT_EXCEEDED',
      quality_score: 'RED',
      quality_score_at: new Date(1_760_000_000 * 1000),
      previous_category: 'MARKETING',
      pending_category: 'MARKETING',
    });
  });

  it('a correct_category equal to the category means nothing is pending', () => {
    const row = { pending_category: 'MARKETING' } as WhatsappTemplate;
    applyRemoteTemplate(
      row,
      {
        ...base,
        status: 'APPROVED',
        category: 'MARKETING',
        correctCategory: 'MARKETING',
      },
      at,
    );
    expect(row.pending_category).toBeNull();
    expect(row.pending_category_at).toBeNull();
  });

  it('a read without the newer fields (field-list step-down) never erases a known rating', () => {
    const row = {
      quality_score: 'GREEN',
      pending_category: 'UTILITY',
    } as WhatsappTemplate;
    applyRemoteTemplate(row, { ...base, status: 'APPROVED' }, at);
    expect(row.quality_score).toBe('GREEN');
    expect(row.pending_category).toBe('UTILITY');
  });

  it('a new Meta status drops the explanation that belonged to the old one', () => {
    const row = {
      meta_status: 'PAUSED',
      meta_status_detail: 'FIRST_PAUSE: …',
    } as WhatsappTemplate;
    applyRemoteTemplate(row, { ...base, status: 'APPROVED' }, at);
    expect(row.meta_status).toBe('APPROVED');
    expect(row.meta_status_detail).toBeNull();
  });
});
