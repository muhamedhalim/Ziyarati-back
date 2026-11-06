import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';

import {
  extractKnowledgeText,
  KnowledgeExtractionError,
  type ExtractableType,
} from './knowledge-extraction';

/**
 * Runs knowledge-file extraction in an isolated worker thread with bounded
 * memory (`resourceLimits`) and a wall-clock timeout, then terminates it.
 *
 * The compiled worker (`knowledge-extraction.worker.js`) exists in every built
 * deployment. Only under ts-node / unit tests, where no .js is emitted, does it
 * fall back to in-process extraction — still under the same timeout.
 */
@Injectable()
export class KnowledgeExtractionService {
  private readonly workerPath = join(__dirname, 'knowledge-extraction.worker.js');

  constructor(private readonly config: ConfigService) {}

  private get timeoutMs(): number {
    return Number(this.config.get('AI_KNOWLEDGE_EXTRACTION_TIMEOUT_MS', 30_000));
  }

  async extract(buffer: Buffer, type: ExtractableType): Promise<string> {
    if (!existsSync(this.workerPath)) {
      return this.withTimeout(extractKnowledgeText(buffer, type));
    }
    return new Promise<string>((resolve, reject) => {
      const worker = new Worker(this.workerPath, {
        workerData: { buffer, type },
        resourceLimits: {
          maxOldGenerationSizeMb: Number(
            this.config.get('AI_KNOWLEDGE_EXTRACTION_HEAP_MB', 256),
          ),
          maxYoungGenerationSizeMb: 32,
          stackSizeMb: 4,
        },
        // No environment (and therefore no secrets) is shared with the worker,
        // and no parent preload hooks or flags (`-r` instrumentation, inspector)
        // are inherited: it runs only the extractor.
        env: {},
        execArgv: [],
      });
      let settled = false;
      const finish = (fn: () => void) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        void worker.terminate();
        fn();
      };
      const timer = setTimeout(
        () =>
          finish(() =>
            reject(
              new KnowledgeExtractionError(
                'ARCHIVE_TOO_LARGE',
                'Reading the file took too long.',
              ),
            ),
          ),
        this.timeoutMs,
      );
      worker.once(
        'message',
        (msg: { ok: boolean; text?: string; code?: string; message?: string }) =>
          finish(() =>
            msg.ok
              ? resolve(msg.text ?? '')
              : reject(
                  new KnowledgeExtractionError(
                    (msg.code ?? 'INVALID_DOCX') as KnowledgeExtractionError['code'],
                    msg.message ?? 'The file could not be read.',
                  ),
                ),
          ),
      );
      worker.once('error', () =>
        finish(() =>
          reject(
            new KnowledgeExtractionError(
              'ARCHIVE_TOO_LARGE',
              'The file could not be read within the processing limits.',
            ),
          ),
        ),
      );
      worker.once('exit', (code) => {
        if (code !== 0)
          finish(() =>
            reject(
              new KnowledgeExtractionError(
                'ARCHIVE_TOO_LARGE',
                'The file could not be read within the processing limits.',
              ),
            ),
          );
      });
    });
  }

  private withTimeout<T>(p: Promise<T>): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const t = setTimeout(
        () =>
          reject(
            new KnowledgeExtractionError('ARCHIVE_TOO_LARGE', 'Reading the file took too long.'),
          ),
        this.timeoutMs,
      );
      p.then(
        (v) => {
          clearTimeout(t);
          resolve(v);
        },
        (e: unknown) => {
          clearTimeout(t);
          reject(e instanceof Error ? e : new Error(String(e)));
        },
      );
    });
  }
}
