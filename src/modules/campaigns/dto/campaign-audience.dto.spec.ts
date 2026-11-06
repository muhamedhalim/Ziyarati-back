import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';

import { CreateCampaignDto } from './create-campaign.dto';
import { UpdateCampaignDto } from './update-campaign.dto';
import { PreviewCampaignAudienceDto } from './preview-campaign-audience.dto';

const TAG = '11111111-1111-4111-8111-111111111111';
const base = { type: 'PROMOTION', name: 'Promo' };

const errorsOf = async (cls: any, plain: Record<string, unknown>) =>
  (await validate(plainToInstance(cls, plain))).map((e) => e.property);

describe('campaign audience DTOs - input validation of tag ids', () => {
  it('accepts a campaign with no tag fields (legacy payload)', async () => {
    expect(await errorsOf(CreateCampaignDto, base)).toEqual([]);
  });

  it('accepts uuid tag ids with ANY / ALL', async () => {
    for (const match of ['ANY', 'ALL']) {
      expect(
        await errorsOf(CreateCampaignDto, {
          ...base,
          audienceTagIds: [TAG],
          audienceTagMatch: match,
        }),
      ).toEqual([]);
    }
  });

  it('accepts an empty list (clears the filter on update)', async () => {
    expect(await errorsOf(UpdateCampaignDto, { audienceTagIds: [] })).toEqual(
      [],
    );
  });

  it('rejects a tag id that is not a uuid (nothing reaches SQL unvalidated)', async () => {
    expect(
      await errorsOf(CreateCampaignDto, {
        ...base,
        audienceTagIds: [`${TAG}'; DROP TABLE customers;--`],
      }),
    ).toContain('audienceTagIds');
    expect(
      await errorsOf(CreateCampaignDto, { ...base, audienceTagIds: ['vip'] }),
    ).toContain('audienceTagIds');
  });

  it('rejects a non-array and an oversized list', async () => {
    expect(
      await errorsOf(CreateCampaignDto, { ...base, audienceTagIds: TAG }),
    ).toContain('audienceTagIds');
    const tooMany = Array.from(
      { length: 51 },
      (_, i) => `11111111-1111-4111-8111-${String(i).padStart(12, '0')}`,
    );
    expect(
      await errorsOf(CreateCampaignDto, { ...base, audienceTagIds: tooMany }),
    ).toContain('audienceTagIds');
  });

  it('rejects an unknown match mode', async () => {
    expect(
      await errorsOf(CreateCampaignDto, { ...base, audienceTagMatch: 'XOR' }),
    ).toContain('audienceTagMatch');
  });

  describe('preview request', () => {
    it('defaults to page 1 / 10 rows and accepts the form fields as-is', async () => {
      const dto = plainToInstance(PreviewCampaignAudienceDto, {
        audienceTagIds: [TAG],
        audienceTagMatch: 'ALL',
        segmentId: TAG,
      });
      expect(await validate(dto)).toEqual([]);
      expect(dto.page).toBe(1);
      expect(dto.limit).toBe(10);
    });

    it('coerces query-style numbers and bounds the page size', async () => {
      const ok = plainToInstance(PreviewCampaignAudienceDto, {
        page: '3',
        limit: '50',
      });
      expect(await validate(ok)).toEqual([]);
      expect(ok.page).toBe(3);

      expect(
        await errorsOf(PreviewCampaignAudienceDto, { limit: 51 }),
      ).toContain('limit');
      expect(
        await errorsOf(PreviewCampaignAudienceDto, { limit: 0 }),
      ).toContain('limit');
      expect(await errorsOf(PreviewCampaignAudienceDto, { page: 0 })).toContain(
        'page',
      );
    });

    it('rejects non-uuid tag ids', async () => {
      expect(
        await errorsOf(PreviewCampaignAudienceDto, { audienceTagIds: ['x'] }),
      ).toContain('audienceTagIds');
    });
  });
});
