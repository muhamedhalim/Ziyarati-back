import { ConfigService } from '@nestjs/config';

import { OpenAiUsageReportService } from './openai-usage-report.service';

const config = (values: Record<string, string | undefined>) =>
  ({ get: (k: string) => values[k] }) as unknown as ConfigService;

const page = (body: unknown, ok = true, status = 200) =>
  Promise.resolve({
    ok,
    status,
    json: () => Promise.resolve(body),
  } as Response);

const FROM = new Date('2026-12-01T00:00:00Z');
const TO = new Date('2026-12-03T00:00:00Z');

describe('OpenAiUsageReportService (read-only provider usage, mocked transport)', () => {
  it('without an admin key it calls nothing and says so', async () => {
    const svc = new OpenAiUsageReportService(
      config({ OPENAI_API_KEY: 'sk-runtime' }),
    );
    const http = jest.fn();
    svc.http = http as never;
    const out = await svc.usage(FROM, TO);
    expect(out.status).toBe('not_configured');
    expect(http).not.toHaveBeenCalled();
  });

  it('reads both usage endpoints with GET only, filtered to the project, by UTC day, following pages', async () => {
    const svc = new OpenAiUsageReportService(
      config({
        OPENAI_ADMIN_KEY: 'sk-admin-test',
        OPENAI_USAGE_PROJECT_ID: 'proj_abc',
      }),
    );
    const http = jest
      .fn()
      .mockImplementationOnce(() =>
        page({
          data: [
            {
              start_time: Date.UTC(2026, 11, 1) / 1000,
              results: [
                {
                  model: 'gpt-5.6-luna-2026-10-01',
                  batch: false,
                  input_tokens: 1000,
                  input_cached_tokens: 300,
                  output_tokens: 200,
                  num_model_requests: 4,
                },
                {
                  model: 'gpt-5.6-luna',
                  batch: true,
                  input_tokens: 50,
                  output_tokens: 5,
                  num_model_requests: 1,
                },
              ],
            },
          ],
          has_more: true,
          next_page: 'page_2',
        }),
      )
      .mockImplementationOnce(() =>
        page({
          data: [
            {
              start_time: Date.UTC(2026, 11, 2) / 1000,
              results: [
                {
                  model: 'gpt-5.6-luna',
                  input_tokens: 10,
                  output_tokens: 1,
                  num_model_requests: 1,
                },
              ],
            },
          ],
          has_more: false,
          next_page: null,
        }),
      )
      .mockImplementationOnce(() =>
        page({
          data: [
            {
              start_time: Date.UTC(2026, 11, 1) / 1000,
              results: [
                {
                  model: 'text-embedding-3-small',
                  input_tokens: 640,
                  num_model_requests: 2,
                },
              ],
            },
          ],
          has_more: false,
        }),
      );
    svc.http = http as never;

    const out = await svc.usage(FROM, TO);
    expect(out.status).toBe('ok');
    if (out.status !== 'ok') return;
    expect(out.projectId).toBe('proj_abc');
    expect(out.truncated).toBe(false);
    expect(out.lines).toEqual([
      {
        day: '2026-12-01',
        kind: 'CHAT',
        model: 'gpt-5.6-luna-2026-10-01',
        mode: 'STANDARD',
        inputTokens: 1000,
        cachedInputTokens: 300,
        outputTokens: 200,
        requests: 4,
      },
      {
        day: '2026-12-01',
        kind: 'CHAT',
        model: 'gpt-5.6-luna',
        mode: 'BATCH',
        inputTokens: 50,
        cachedInputTokens: 0,
        outputTokens: 5,
        requests: 1,
      },
      {
        day: '2026-12-02',
        kind: 'CHAT',
        model: 'gpt-5.6-luna',
        mode: 'STANDARD',
        inputTokens: 10,
        cachedInputTokens: 0,
        outputTokens: 1,
        requests: 1,
      },
      {
        day: '2026-12-01',
        kind: 'EMBEDDING',
        model: 'text-embedding-3-small',
        mode: 'STANDARD',
        inputTokens: 640,
        cachedInputTokens: 0,
        outputTokens: 0,
        requests: 2,
      },
    ]);

    const urls = http.mock.calls.map((c) => new URL(String(c[0])));
    expect(urls.map((u) => u.pathname)).toEqual([
      '/v1/organization/usage/completions',
      '/v1/organization/usage/completions',
      '/v1/organization/usage/embeddings',
    ]);
    for (const [, init] of http.mock.calls) {
      expect(init.method).toBe('GET');
      expect(init.headers.Authorization).toBe('Bearer sk-admin-test');
    }
    expect(urls[0].searchParams.get('start_time')).toBe(
      String(FROM.getTime() / 1000),
    );
    expect(urls[0].searchParams.get('end_time')).toBe(
      String(TO.getTime() / 1000),
    );
    expect(urls[0].searchParams.get('bucket_width')).toBe('1d');
    expect(urls[0].searchParams.getAll('project_ids')).toEqual(['proj_abc']);
    expect(urls[0].searchParams.getAll('group_by')).toEqual(['model', 'batch']);
    expect(urls[1].searchParams.get('page')).toBe('page_2');
    expect(urls[2].searchParams.getAll('group_by')).toEqual(['model']);
  });

  it('an HTTP error is reported as unavailable, without the key', async () => {
    const svc = new OpenAiUsageReportService(
      config({ OPENAI_ADMIN_KEY: 'sk-admin-secret' }),
    );
    svc.http = jest.fn(() => page({}, false, 401)) as never;
    const out = await svc.usage(FROM, TO);
    expect(out).toEqual({
      status: 'unavailable',
      projectId: null,
      reason: 'usage/completions answered HTTP 401',
    });
    expect(JSON.stringify(out)).not.toContain('sk-admin-secret');
  });
});
