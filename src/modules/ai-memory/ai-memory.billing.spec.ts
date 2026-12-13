import { AiMemoryService } from './ai-memory.service';

/**
 * A guest conversion summarises the public booking assistant's conversation into
 * the clinic's memory. That summary is a by-product of the platform-paid
 * assistant, so its embedding is charged to the guest-discovery tenant and
 * recorded as PLATFORM, never to the clinic's plan.
 */
describe('AiMemoryService — who pays for a memory embedding', () => {
  function build() {
    const memories = {
      create: jest.fn((row: Record<string, unknown>) => row),
      save: jest.fn(async (row: Record<string, unknown>) => ({
        ...row,
        id: 'mem-1',
      })),
    };
    const embedder = {
      isConfigured: () => true,
      embed: jest
        .fn()
        .mockResolvedValue({ vectors: [[0.1]], model: 'm', tokens: 5 }),
    };
    const vector = {
      isAvailable: () => true,
      upsert: jest.fn().mockResolvedValue(undefined),
    };
    const dataSource = {
      query: jest.fn().mockResolvedValue([{ content: 'I need a dentist' }]),
    };
    const service = new AiMemoryService(
      memories as never,
      embedder as never,
      vector as never,
      dataSource as never,
    );
    return { service, embedder };
  }

  it('guest conversion: PLATFORM-paid, metered on the discovery tenant', async () => {
    const { service, embedder } = build();
    await service.summarizeConversation(
      'clinic-x',
      'conv-1',
      'cust-1',
      'guest-discovery',
    );
    expect(embedder.embed).toHaveBeenCalledWith(
      'clinic-x',
      expect.any(Array),
      expect.objectContaining({
        kind: 'MEMORY',
        quotaTenantId: 'guest-discovery',
        costOwner: 'PLATFORM',
      }),
    );
  });

  it('a clinic summarising its own conversation: CLINIC-paid (no override)', async () => {
    const { service, embedder } = build();
    await service.summarizeConversation(
      'clinic-x',
      'conv-1',
      'cust-1',
      'clinic-x',
    );
    const context = embedder.embed.mock.calls[0][2] as Record<string, unknown>;
    expect(context.costOwner).toBeUndefined();
    expect(context.quotaTenantId).toBeUndefined();
  });
});
