import { MetaGraphClient } from './meta-graph.client';
import { MetaConfig } from './meta.config';
import { AppError, ErrorCode } from '../../../common/errors';

/**
 * `DELETE /{waba_id}/subscribed_apps` — the inverse of the webhook
 * subscription Embedded Signup creates. HTTP is mocked at `fetch`; no real
 * Meta call is made.
 */
describe('MetaGraphClient.unsubscribeAppFromWaba', () => {
  let client: MetaGraphClient;
  let fetchMock: jest.Mock;

  const config = {
    graphVersion: 'v25.0',
    httpTimeoutMs: 10_000,
    graphUrl: (path: string) =>
      `https://graph.facebook.com/v25.0/${path.replace(/^\//, '')}`,
  } as unknown as MetaConfig;

  const res = (status: number, body: unknown) => ({
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
    headers: new Map(),
  });

  beforeEach(() => {
    fetchMock = jest.fn();
    global.fetch = fetchMock as unknown as typeof fetch;
    client = new MetaGraphClient(config);
  });

  afterEach(() => jest.restoreAllMocks());

  it('DELETEs the WABA subscribed_apps edge with the bearer token and no body', async () => {
    fetchMock.mockResolvedValueOnce(res(200, { success: true }));

    await expect(client.unsubscribeAppFromWaba('123', 'tok-1')).resolves.toBe(
      'unsubscribed',
    );

    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('https://graph.facebook.com/v25.0/123/subscribed_apps');
    expect(init.method).toBe('DELETE');
    expect(init.headers.Authorization).toBe('Bearer tok-1');
    expect(init.body).toBeUndefined();
  });

  it('url-encodes the WABA id', async () => {
    fetchMock.mockResolvedValueOnce(res(200, { success: true }));
    await client.unsubscribeAppFromWaba('1/../me', 'tok');
    expect(fetchMock.mock.calls[0][0]).toContain('1%2F..%2Fme/subscribed_apps');
  });

  it('treats "not found or not subscribed" (code 803) as already done — retries are harmless', async () => {
    fetchMock.mockResolvedValueOnce(
      res(400, { error: { code: 803, message: 'not subscribed' } }),
    );
    await expect(client.unsubscribeAppFromWaba('123', 'tok')).resolves.toBe(
      'not_subscribed',
    );
  });

  it('treats HTTP 404 as already done', async () => {
    fetchMock.mockResolvedValueOnce(
      res(404, { error: { code: 100, message: 'Unknown path' } }),
    );
    await expect(client.unsubscribeAppFromWaba('123', 'tok')).resolves.toBe(
      'not_subscribed',
    );
  });

  it('propagates a permission refusal (403 / subcode 1349174) as an AppError', async () => {
    fetchMock.mockResolvedValueOnce(
      res(403, {
        error: {
          code: 200,
          error_subcode: 1349174,
          message: "Your app doesn't have permission",
        },
      }),
    );
    const err = await client
      .unsubscribeAppFromWaba('123', 'tok')
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AppError);
    expect((err as AppError).code).toBe(ErrorCode.UNPROCESSABLE_ENTITY);
    expect((err as AppError).internalContext).toMatchObject({
      httpStatus: 403,
      metaSubcode: 1349174,
    });
  });

  it('refuses an unconfirmed 200 (success !== true)', async () => {
    fetchMock.mockResolvedValueOnce(res(200, { success: false }));
    await expect(
      client.unsubscribeAppFromWaba('123', 'tok'),
    ).rejects.toBeInstanceOf(AppError);
  });

  it('surfaces a timeout as retriable, never as success', async () => {
    fetchMock.mockRejectedValueOnce(
      Object.assign(new Error('aborted'), { name: 'AbortError' }),
    );
    const err = (await client
      .unsubscribeAppFromWaba('123', 'tok')
      .catch((e: unknown) => e)) as AppError;
    expect(err).toBeInstanceOf(AppError);
    expect(err.publicContext).toMatchObject({
      meta: { kind: 'timeout', retriable: true },
    });
  });
});
