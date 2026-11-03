import { BadRequestException } from '@nestjs/common';

import { GlobalValidationPipe } from '../../../common/pipes/global-validation.pipe';
import {
  SubmitTrialFeedbackDto,
  TRIAL_FEEDBACK_COMMENT_MAX,
} from './trial-feedback.dto';
import {
  ListTrialEngagementQueryDto,
  ListTrialFeedbackQueryDto,
} from './list-trial-engagement.query.dto';

/** Runs the SAME pipe the app installs (whitelist + forbidNonWhitelisted + transform). */
const pipe = new GlobalValidationPipe();
const run = <T>(type: new () => T, value: unknown) =>
  pipe.transform(value, { type: 'body', metatype: type }) as Promise<T>;
const runQuery = <T>(type: new () => T, value: unknown) =>
  pipe.transform(value, { type: 'query', metatype: type }) as Promise<T>;

describe('SubmitTrialFeedbackDto', () => {
  it.each([1, 2, 3, 4, 5])('accepts rating %d', async (rating) => {
    await expect(
      run(SubmitTrialFeedbackDto, { rating }),
    ).resolves.toMatchObject({ rating });
  });

  it.each([0, 6, -1, 3.5, 100, null, 'five', '', {}, []])(
    'rejects rating %p',
    async (rating) => {
      await expect(
        run(SubmitTrialFeedbackDto, { rating }),
      ).rejects.toBeInstanceOf(BadRequestException);
    },
  );

  it('requires a rating', async () => {
    await expect(run(SubmitTrialFeedbackDto, {})).rejects.toBeInstanceOf(
      BadRequestException,
    );
    await expect(
      run(SubmitTrialFeedbackDto, { comment: 'x' }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('accepts a comment up to the limit and rejects one over it', async () => {
    const ok = 'a'.repeat(TRIAL_FEEDBACK_COMMENT_MAX);
    await expect(
      run(SubmitTrialFeedbackDto, { rating: 4, comment: ok }),
    ).resolves.toMatchObject({
      comment: ok,
    });
    await expect(
      run(SubmitTrialFeedbackDto, { rating: 4, comment: ok + 'a' }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('trims the comment and treats a blank one as absent', async () => {
    await expect(
      run(SubmitTrialFeedbackDto, { rating: 4, comment: '  great  ' }),
    ).resolves.toMatchObject({ comment: 'great' });
    const blank = await run(SubmitTrialFeedbackDto, {
      rating: 4,
      comment: '   ',
    });
    expect(blank.comment).toBeUndefined();
  });

  it('refuses a structured comment instead of storing "[object Object]"', async () => {
    await expect(
      run(SubmitTrialFeedbackDto, { rating: 4, comment: { $ne: 1 } }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('stores markup as plain text — it is escaped on output, never interpreted', async () => {
    const comment = '<script>alert(1)</script>';
    await expect(
      run(SubmitTrialFeedbackDto, { rating: 1, comment }),
    ).resolves.toMatchObject({
      comment,
    });
  });

  it('accepts a UUID messageId only', async () => {
    const id = '8f14e45f-ceea-467a-9575-1d4c2f2f7b3a';
    await expect(
      run(SubmitTrialFeedbackDto, { rating: 4, messageId: id }),
    ).resolves.toMatchObject({ messageId: id });
    await expect(
      run(SubmitTrialFeedbackDto, { rating: 4, messageId: 'not-a-uuid' }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  // Mass assignment / IDOR: the body can never choose the clinic or the trial.
  it.each([
    'tenantId',
    'tenant_id',
    'subscriptionId',
    'subscription_id',
    'submitted_by_user_id',
    'id',
    'created_at',
  ])('rejects an unknown property %s', async (key) => {
    await expect(
      run(SubmitTrialFeedbackDto, {
        rating: 4,
        [key]: '8f14e45f-ceea-467a-9575-1d4c2f2f7b3a',
      }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });
});

describe('admin list queries', () => {
  it('apply paging defaults', async () => {
    await expect(
      runQuery(ListTrialEngagementQueryDto, {}),
    ).resolves.toMatchObject({
      page: 1,
      limit: 25,
    });
    await expect(
      runQuery(ListTrialFeedbackQueryDto, {}),
    ).resolves.toMatchObject({
      page: 1,
      limit: 25,
    });
  });

  it.each([
    { page: 0 },
    { limit: 0 },
    { limit: 101 },
    { page: 'x' },
    { search: 'a'.repeat(101) },
  ])('reject %p on the trials list', async (q) => {
    await expect(
      runQuery(ListTrialEngagementQueryDto, q),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it.each([{ rating: 0 }, { rating: 6 }, { rating: 'x' }, { limit: 101 }])(
    'reject %p on the feedback list',
    async (q) => {
      await expect(
        runQuery(ListTrialFeedbackQueryDto, q),
      ).rejects.toBeInstanceOf(BadRequestException);
    },
  );

  it('coerces numeric strings from the query string', async () => {
    await expect(
      runQuery(ListTrialFeedbackQueryDto, {
        rating: '5',
        page: '2',
        limit: '10',
      }),
    ).resolves.toMatchObject({ rating: 5, page: 2, limit: 10 });
  });

  it('rejects unknown query parameters', async () => {
    await expect(
      runQuery(ListTrialEngagementQueryDto, { tenantId: 'x' }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });
});
