import type { DataSource } from 'typeorm';

import type { KnowledgeContentCipher } from '../../../src/modules/ai/knowledge/knowledge-content-cipher.service';

export interface KbRowRef {
  id: string;
  tenantId: string;
  agentId: string | null;
}

/**
 * `ai_knowledge_bases` rows whose PLAINTEXT contains `needle`.
 *
 * Knowledge content is sealed at rest (`enc:v1:…`) whenever
 * CREDENTIALS_ENCRYPTION_KEY is set — which CI always does — so a SQL
 * `content LIKE '%needle%'` can never match a stored row. Rows are therefore
 * read and opened with the app's own cipher, exactly as the retrieval path
 * does. A row that cannot be opened (sealed under some other key) cannot hold
 * the needle for this deployment and is skipped rather than failing the probe.
 */
export async function kbRowsContaining(
  ds: DataSource,
  cipher: KnowledgeContentCipher,
  needle: string,
  tenantId?: string,
): Promise<KbRowRef[]> {
  const rows: Array<KbRowRef & { content: string }> = await ds.query(
    `SELECT id, "tenantId", "agentId", content FROM ai_knowledge_bases
      ${tenantId ? 'WHERE "tenantId" = $1' : ''}`,
    tenantId ? [tenantId] : [],
  );
  return rows
    .filter((r) => {
      try {
        return cipher.open(r.content).includes(needle);
      } catch {
        return false;
      }
    })
    .map(({ id, tenantId: t, agentId }) => ({ id, tenantId: t, agentId }));
}

/** The `ai_kb_embeddings` sidecar rows of the given knowledge rows. */
export async function embeddingRowsOf(
  ds: DataSource,
  kbIds: string[],
): Promise<Array<{ tenant_id: string; agent_id: string | null }>> {
  if (kbIds.length === 0) return [];
  return ds.query(
    `SELECT DISTINCT tenant_id, agent_id FROM ai_kb_embeddings WHERE kb_id = ANY($1::uuid[])`,
    [kbIds],
  );
}
