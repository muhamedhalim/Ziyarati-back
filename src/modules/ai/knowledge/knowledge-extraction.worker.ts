import { parentPort, workerData } from 'node:worker_threads';

import {
  extractKnowledgeText,
  KnowledgeExtractionError,
  type ExtractableType,
} from './knowledge-extraction';

/**
 * Worker-thread entry for knowledge extraction. Runs with the heap limits and
 * wall-clock timeout `KnowledgeExtractionService` imposes, so a hostile or
 * pathological file can exhaust only this thread, never the API process.
 * It receives bytes and returns text — it has no database, no storage client,
 * no secrets and no network use.
 */
const { buffer, type } = workerData as { buffer: Uint8Array; type: ExtractableType };

extractKnowledgeText(Buffer.from(buffer), type)
  .then((text) => parentPort?.postMessage({ ok: true, text }))
  .catch((err: unknown) =>
    parentPort?.postMessage({
      ok: false,
      code: err instanceof KnowledgeExtractionError ? err.code : 'EXTRACTION_FAILED',
      message:
        err instanceof KnowledgeExtractionError
          ? err.message
          : 'The file could not be read.',
    }),
  );
