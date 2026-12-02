import {
  classificationHint,
  PROVIDER_FILTER_PARAMETERS,
  providerFilterFromArgs,
} from './provider-filter-args';
import { AI_TOOLS } from './ai-tools.constants';
import { AI_PUBLIC_BOOKING_TOOLS } from './ai-public-booking-tools.constants';

describe('provider grade / classification tool filters', () => {
  it('maps "عندكم استشاري جلدية؟" arguments onto the roster filter', () => {
    expect(
      providerFilterFromArgs({
        professionalTitle: 'CONSULTANT',
        classification: ' جلدية ',
      }),
    ).toEqual({ professionalTitle: 'CONSULTANT', classification: 'جلدية' });
  });

  it('drops anything the model made up, and bounds the free text', () => {
    expect(
      providerFilterFromArgs({
        professionalTitle: 'SURGEON',
        classification: 7,
      }),
    ).toEqual({});
    expect(
      providerFilterFromArgs({ classification: 'x'.repeat(500) })
        .classification,
    ).toHaveLength(80);
  });

  it('hands back the real names only when a classification matched nobody', async () => {
    const discovery = {
      listProviderClassificationNames: jest.fn().mockResolvedValue(['Skin']),
    } as never;
    await expect(
      classificationHint(discovery, 't', { classification: 'derm' }, 0),
    ).resolves.toEqual({ availableClassifications: ['Skin'] });
    await expect(
      classificationHint(discovery, 't', { classification: 'derm' }, 2),
    ).resolves.toEqual({});
    await expect(classificationHint(discovery, 't', {}, 0)).resolves.toEqual(
      {},
    );
  });

  it.each([
    ['list_clinic_doctors', AI_TOOLS],
    ['list_branch_doctors', AI_PUBLIC_BOOKING_TOOLS],
  ])('%s advertises both filters', (name, definitions) => {
    const tool = definitions.find((d) => d.name === name)!;
    expect(
      (tool.parameters as { properties: object }).properties,
    ).toMatchObject(PROVIDER_FILTER_PARAMETERS);
  });
});
